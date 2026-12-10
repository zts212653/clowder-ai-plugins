import type { CueRecallSourceView, MemoryRecallPageSourcePort } from '@clowder-ai/plugin-memory-contract/cue';
import { type MemoryPeopleLegacyReadPort, personIdSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryCueInvocationEntry } from '@clowder-ai/plugin-memory-contract/recall';
import type { EventMemoryStore } from '../events/EventMemoryStore.js';
import { LegacyPersonRead } from '../people/legacy-person-read.js';
import { personMemoryCardRevision } from '../people/person-memory-card-revision.js';
import { PersonMemoryOwnerReadService } from '../people/PersonMemoryOwnerReadService.js';
import { boundedRelationshipCard } from '../people/PersonMemoryRecallService.js';
import {
  assertProfilePathSegment,
  CURRENT_CORPUS_PROFILE_URI,
  CURRENT_RELATIONSHIP_PROFILE_URI,
} from '../profile/profile-contract.js';
import type { ProfileMemoryLifecycleStore } from '../profile/ProfileMemoryLifecycleStore.js';
import { readEventCueMetadata } from './event-cue-display.js';
import { createTasteCueProjection, type TasteCueData } from './taste-cue-display.js';

type RecallCue = Pick<
  MemoryCueInvocationEntry,
  'cueId' | 'resolverFamily' | 'sourceAnchor' | 'sourceRevision' | 'consumerCatId'
>;
type RecallCueReader = (threadId: string, cue: RecallCue, invocationId?: string) => Promise<CueRecallSourceView | null>;
type Reason = CueRecallSourceView['sourceUnavailableReason'];

const title = (value: string | undefined) => value?.trim().slice(0, 240) || undefined;

function unavailable(kind: RecallCue['resolverFamily'], sourceUnavailableReason?: Reason): CueRecallSourceView {
  return {
    kind,
    href: null,
    titleStatus: 'unavailable',
    ...(sourceUnavailableReason ? { sourceUnavailableReason } : {}),
  };
}
function memoryHref(family: string, memoryId: string, revision: string, threadId: string) {
  return '/memory?' + new URLSearchParams({ family, memoryId, revision, from: threadId });
}
function messageHref(threadId: string, messageId: string) {
  return '/thread/' + encodeURIComponent(threadId) + '?message=' + encodeURIComponent(messageId);
}

export function createRecallCueSourceView(options: {
  owner: string;
  native: Pick<MemoryRecallPageSourcePort, 'readRecallMessage' | 'readRecallTasteProposal' | 'readRecallProfileNames'>;
  profile: Pick<ProfileMemoryLifecycleStore, 'get'>;
  events: Pick<EventMemoryStore, 'getEvent'>;
  readEventNavigation?: (coordinate: { threadId: string; messageId: string }) => Promise<boolean>;
  people?: Pick<MemoryPeopleLegacyReadPort, 'get' | 'members'>;
  tasteProposals?: {
    approved(
      owner: string,
      coordinate: { proposalId: string; sourcePath: string },
    ): {
      threadId: string;
      sourceMessageId?: string | null;
    } | null;
  };
  taste?: TasteCueData;
}): RecallCueReader {
  const { owner, native, profile, events, people, taste, tasteProposals } = options;
  const peopleReader = people && new PersonMemoryOwnerReadService(new LegacyPersonRead(people));
  const tasteProjection =
    taste &&
    createTasteCueProjection(taste, async (userId, { proposalId, sourcePath }) => {
      const candidate = tasteProposals?.approved(userId, { proposalId, sourcePath });
      const legacy = tasteProposals ? undefined : await native.readRecallTasteProposal?.({ proposalId });
      const original = candidate
        ? { threadId: candidate.threadId, messageId: candidate.sourceMessageId }
        : legacy?.status === 'approved' && legacy.vignettePath === sourcePath
          ? legacy
          : undefined;
      const messageId = original?.messageId;
      return original && messageId && (await native.readRecallMessage?.({ threadId: original.threadId, messageId }))
        ? { threadId: original.threadId, messageId }
        : null;
    });

  async function readProfile(threadId: string, cue: RecallCue): Promise<CueRecallSourceView> {
    const { sourceAnchor, sourceRevision, consumerCatId } = cue;
    let memoryId: string;
    const opening = sourceAnchor.startsWith('profile:opening-');
    if (sourceAnchor === 'profile:' + CURRENT_CORPUS_PROFILE_URI) memoryId = 'corpus';
    else if (
      sourceAnchor === 'profile:opening-capsule' ||
      sourceAnchor === 'profile:' + CURRENT_RELATIONSHIP_PROFILE_URI
    )
      memoryId = 'capsule';
    else if (sourceAnchor.startsWith('profile:primer:') || sourceAnchor.startsWith('profile:opening-primer:')) {
      const match = /^profile:(?:opening-)?primer:([^:]+):([^:]+)$/.exec(sourceAnchor);
      try {
        if (!match || decodeURIComponent(match[2]!) !== consumerCatId) return unavailable('profile', 'scope_revoked');
        memoryId = 'primer:' + assertProfilePathSegment('relationshipKey', decodeURIComponent(match[1]!));
      } catch {
        return unavailable('profile', 'scope_revoked');
      }
    } else return unavailable('profile');
    const entry = profile.get(owner, memoryId);
    if (!entry || entry.status !== 'active') return unavailable('profile', 'source_forgotten');
    if (entry.id !== memoryId) return unavailable('profile', 'scope_revoked');
    if (entry.revision !== sourceRevision) return unavailable('profile', 'source_corrected');

    let name = memoryId === 'capsule' ? '关于你' : entry.title;
    if (memoryId.startsWith('primer:')) {
      const names = await native.readRecallProfileNames?.({ relationshipKey: memoryId.slice('primer:'.length) });
      name = names?.length ? '与 ' + [...new Set(names)].join('、') + ' 的关系画像' : '关系画像';
    }
    const href = memoryHref('profile', memoryId, sourceRevision, threadId);
    return { kind: 'profile', title: name, memoryHref: href, href, ...(opening ? { profileMemoryId: memoryId } : {}) };
  }

  async function readSource(threadId: string, cue: RecallCue): Promise<CueRecallSourceView | null> {
    const { resolverFamily: kind, sourceAnchor, sourceRevision } = cue;
    if (kind === 'profile') return readProfile(threadId, cue);
    if (kind === 'event') {
      return readEventCueMetadata(
        events,
        { ownerUserId: owner, threadId, anchor: sourceAnchor, revision: sourceRevision },
        options.readEventNavigation ?? (async (coordinate) => (await native.readRecallMessage?.(coordinate)) === true),
      );
    }

    if (kind === 'person_entity') {
      if (!peopleReader || !sourceAnchor.startsWith('person-memory:')) return unavailable(kind);
      const selected = personIdSchema.safeParse(sourceAnchor.slice('person-memory:'.length));
      if (!selected.success) return unavailable(kind);
      const loaded = await peopleReader.loadOwnedPerson(owner, selected.data);
      if (!loaded || loaded.person.status !== 'active') return unavailable(kind);
      const { person, claims, relationships, events: interactions } = loaded;
      const relationship = relationships.at(-1);
      if (!relationship) return unavailable(kind);
      const card = boundedRelationshipCard({
        personId: person.personId,
        displayName: person.displayName,
        relationship,
        claims,
        events: interactions,
      });
      if (personMemoryCardRevision(card) !== sourceRevision) return unavailable(kind, 'source_corrected');
      const refs = [
        ...new Map(card.provenanceRefs.map((ref) => [JSON.stringify([ref.threadId, ref.messageId]), ref])).values(),
      ];
      let first = refs.at(0);
      // A delivered relationship card has one provenance set. Revoking any source hides the message link.
      for (const ref of refs) {
        if (
          await native.readRecallMessage?.({
            threadId: ref.threadId,
            messageId: ref.messageId,
            requireOwnerAuthorship: true,
          })
        )
          continue;
        first = undefined;
        break;
      }
      const href = first ? messageHref(first.threadId, first.messageId) : null;
      return {
        kind,
        title: title(person.displayName),
        href,
        messageHref: href,
        memoryHref: memoryHref('person', person.personId, sourceRevision, threadId),
      };
    }

    if (kind !== 'taste' || !tasteProjection) return null;
    const view = await tasteProjection.metadata({ ownerUserId: owner, anchor: sourceAnchor, revision: sourceRevision });
    if (view.status === 'not_available') return unavailable(kind, view.invalidationReason);
    if (!view.memoryId) return { kind, href: null, ...(view.title ? { title: view.title } : {}) };
    const href = view.message ? messageHref(view.message.threadId, view.message.messageId) : null;
    return {
      kind,
      title: view.title,
      href,
      messageHref: href,
      memoryHref: memoryHref('taste', view.memoryId, sourceRevision, threadId),
    };
  }
  return (threadId: string, cue: RecallCue) => readSource(threadId, cue).catch(() => unavailable(cue.resolverFamily));
}
