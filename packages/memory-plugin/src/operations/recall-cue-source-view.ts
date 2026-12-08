import type { CueRecallSourceView, MemoryRecallPageSourcePort } from '@clowder-ai/plugin-memory-contract/cue';
import { type MemoryPeopleLegacyReadPort, personIdSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryCueInvocationEntry } from '@clowder-ai/plugin-memory-contract/recall';
import { z } from 'zod';
import { CanonicalTasteMemoryCueSource } from '../cue/sources/TasteMemoryCueSource.js';
import { type EventMemoryStore, eventMemoryRevision } from '../events/EventMemoryStore.js';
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
import { sourcePathFromTasteAnchor, tasteMemoryId } from '../taste/taste-memory-identity.js';
import type { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import { TasteMemoryReader } from '../taste/TasteMemoryReader.js';
import type { TasteRepository } from '../taste/TasteRepository.js';

type RecallCue = Pick<MemoryCueInvocationEntry, 'resolverFamily' | 'sourceAnchor' | 'sourceRevision' | 'consumerCatId'>;
type Reason = CueRecallSourceView['sourceUnavailableReason'];

const tasteTitleFields = z.object({
  takeaway: z.string().optional(),
  quotes: z.string().array().optional(),
  when: z.string().optional(),
});
const tasteCuePayload = z.object({
  vignettes: z.object({ payload: tasteTitleFields }).array().optional(),
  vignette: tasteTitleFields.extend({ payload: tasteTitleFields.optional() }).optional(),
});

const title = (value: string | undefined) => value?.trim().slice(0, 240) || undefined;
const tasteTitle = (payload: z.infer<typeof tasteTitleFields>) =>
  title(payload.takeaway) ?? title(payload.quotes?.[0]) ?? title(payload.when);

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
  people?: Pick<MemoryPeopleLegacyReadPort, 'get' | 'members'>;
  taste?: {
    owner: string;
    repository: TasteRepository;
    lifecycle: Pick<TasteMemoryLifecycleStore, 'isReadable' | 'sourceDisposition'>;
  };
}) {
  const { owner, native, profile, events, people, taste } = options;
  const peopleReader = people && new PersonMemoryOwnerReadService(new LegacyPersonRead(people));
  const tasteReader = taste && new TasteMemoryReader(taste.repository, taste.owner, { lifecycle: taste.lifecycle });
  const tasteCues = taste && new CanonicalTasteMemoryCueSource(taste.repository, taste.owner, taste.lifecycle);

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
      if (!sourceAnchor.startsWith('event-memory:')) return unavailable(kind);
      const event = events.getEvent(sourceAnchor.slice('event-memory:'.length));
      if (!event || event.ownerUserId !== owner) return unavailable(kind, 'source_forgotten');
      if (event.threadId !== threadId) return unavailable(kind, 'scope_revoked');
      if (event.status !== 'active' || eventMemoryRevision(event) !== sourceRevision)
        return unavailable(kind, 'source_corrected');
      const coordinate = { threadId: event.threadId, messageId: event.messageId };
      const href = (await native.readRecallMessage?.(coordinate))
        ? messageHref(coordinate.threadId, coordinate.messageId)
        : null;
      return {
        kind,
        title: title(event.summary),
        href,
        messageHref: href,
        memoryHref: memoryHref('event', event.eventId, sourceRevision, threadId),
      };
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

    if (kind !== 'taste' || !taste || !tasteReader || !tasteCues) return null;
    const sourcePath = sourcePathFromTasteAnchor(sourceAnchor);
    if (sourcePath === null) {
      const read = await tasteCues.read({ ownerUserId: owner, anchor: sourceAnchor, expectedRevision: sourceRevision });
      if (read.status !== 'ok')
        return unavailable(kind, read.invalidationReason === 'source_corrected' ? 'source_corrected' : undefined);
      const { vignettes, vignette } = tasteCuePayload.parse(read.payload);
      const name = vignettes
        ? title(
            vignettes
              .map((item) => tasteTitle(item.payload))
              .filter(Boolean)
              .join('；'),
          )
        : vignette && (tasteTitle(vignette) ?? (vignette.payload && tasteTitle(vignette.payload)));
      return { kind, href: null, ...(name ? { title: name } : {}) };
    }
    if (owner !== taste.owner) return unavailable(kind, 'scope_revoked');
    const memory = await tasteReader.read({ ownerUserId: owner, sourcePath });
    if (!memory) {
      const status = taste.lifecycle.sourceDisposition(owner, sourcePath);
      return unavailable(
        kind,
        status === 'forgotten' ? 'source_forgotten' : status === 'retired' ? 'source_corrected' : undefined,
      );
    }
    if (memory.revision !== sourceRevision) return unavailable(kind, 'source_corrected');
    const proposal = memory.payload.proposalId
      ? await native.readRecallTasteProposal?.({ proposalId: memory.payload.proposalId })
      : null;
    const href =
      proposal?.status === 'approved' &&
      proposal.vignettePath === sourcePath &&
      proposal.messageId &&
      (await native.readRecallMessage?.({ threadId: proposal.threadId, messageId: proposal.messageId }))
        ? messageHref(proposal.threadId, proposal.messageId)
        : null;
    return {
      kind,
      title: tasteTitle(memory.payload),
      href,
      messageHref: href,
      memoryHref: memoryHref('taste', tasteMemoryId(sourcePath), sourceRevision, threadId),
    };
  }
  return (threadId: string, cue: RecallCue) => readSource(threadId, cue).catch(() => unavailable(cue.resolverFamily));
}
