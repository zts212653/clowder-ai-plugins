import {
  peopleRecallDisplayDispatchSchema,
  type PeopleRecallDisplayResult,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';
import { PersonMemoryOwnerReadService } from '../people/PersonMemoryOwnerReadService.js';
import { boundedRelationshipCard } from '../people/PersonMemoryRecallService.js';
import { personMemoryCardRevision } from '../people/person-memory-card-revision.js';
import type { createPrivatePeopleStore } from '../people/people-private-store.js';
import { createPrivatePeopleRead } from './people-read.js';

const unavailable = { status: 'not_available' } as const;

export function createPrivatePeopleRecallDisplay(
  store: ReturnType<typeof createPrivatePeopleStore>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent' | 'canReadThread' | 'readMessage' | 'messageAvailability'>,
) {
  return async (value: unknown, actor?: PluginActionContext): Promise<PeopleRecallDisplayResult> => {
    const { input } = peopleRecallDisplayDispatchSchema.parse(value);
    const unavailableFor = (invalidationReason: 'source_forgotten' | 'source_corrected' | 'scope_revoked') =>
      input.kind === 'availability' ? { ...unavailable, invalidationReason } : unavailable;
    if (!actor || actor.catId !== 'user' || (!actor.browserAuthority && actor.ownerAuthProvenance !== 'strict'))
      return unavailableFor('scope_revoked');
    const caller = await source.caller();
    const { userId, threadId } = actor;
    if (
      caller.viewer.type !== 'user' || !caller.privateOwnerAccess || caller.userId !== userId ||
      caller.threadId !== threadId || caller.invocationId !== actor.invocationId ||
      !(await source.canReadThread(threadId))
    ) return unavailableFor('scope_revoked');

    const reader = createPrivatePeopleRead(store.forOwner(userId, source.assertCurrent.bind(source)));
    if (input.kind === 'label') {
      const person = await reader.getPerson(userId, input.personId);
      await source.assertCurrent();
      return person?.status === 'active' ? { status: 'ready', displayName: person.displayName, message: null } : unavailable;
    }

    const snapshot = await new PersonMemoryOwnerReadService(reader).loadOwnedPerson(userId, input.personId);
    if (snapshot?.person.status !== 'active') return unavailableFor('source_forgotten');
    const { person, claims, relationships, events } = snapshot;
    const relationship = relationships.at(-1);
    if (!relationship) return unavailableFor('source_forgotten');
    const card = boundedRelationshipCard({
      personId: person.personId, displayName: person.displayName, relationship, claims, events,
    });
    if (personMemoryCardRevision(card) !== input.revision)
      return input.kind === 'availability' ? unavailableFor('source_corrected') : { status: 'version_changed' };
    const refs = card.provenanceRefs;
    if (input.kind === 'availability') {
      if (!source.messageAvailability) return unavailable;
      for (const ref of refs) {
        const status = await source.messageAvailability(ref.threadId, ref.messageId);
        if (status !== 'available') return unavailableFor(status === 'missing' ? 'source_forgotten' : 'scope_revoked');
      }
      await source.assertCurrent();
      return { status: 'available' };
    }

    let message = refs[0] ? { threadId: refs[0].threadId, messageId: refs[0].messageId } : null;
    for (const ref of refs) {
      const original = await source.readMessage(ref.threadId, ref.messageId);
      if (original?.author.kind === 'user' && original.author.userId === userId) continue;
      message = null;
      break;
    }
    await source.assertCurrent();
    return { status: 'ready', displayName: person.displayName, message };
  };
}
