import {
  type PeopleDispositionEpisodesResult,
  peopleDispositionEpisodesDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';
import { createPrivatePeopleDispositionEntryRead } from '../people/people-disposition-entry-read.js';
import type { createPrivatePeopleStore } from '../people/people-private-store.js';

export function createPrivatePeopleDispositionEpisodes(
  store: ReturnType<typeof createPrivatePeopleStore>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
) {
  return async (value: unknown, actor?: PluginActionContext): Promise<PeopleDispositionEpisodesResult> => {
    const { input: { after, subjectRef, limit } } = peopleDispositionEpisodesDispatchSchema.parse(value);
    if (!actor || actor.catId !== 'user' || (actor.ownerAuthProvenance !== 'strict' && !actor.browserAuthority))
      return { status: 'not_available' };
    const caller = await source.caller();
    if (caller.userId !== actor.userId || caller.viewer.type !== 'user' || !caller.privateOwnerAccess ||
      caller.threadId !== actor.threadId || caller.invocationId !== actor.invocationId) return { status: 'not_available' };
    const current = async () => {
      actor.signal?.throwIfAborted();
      await source.assertCurrent();
      actor.signal?.throwIfAborted();
    };
    await current();
    const access = store.forOwner(caller.userId, current);
    const read = createPrivatePeopleDispositionEntryRead(caller.userId, access);
    const index = subjectRef ? { family: 'dispositionSubject', id: subjectRef } as const : { family: 'dispositionEpisodes' } as const;
    let cursorState: Extract<PeopleDispositionEpisodesResult, { status: 'ready' }>['cursorState'] = 'start';
    if (after) {
      const score = access.score(index, after.sourceRef);
      cursorState = score === undefined ? 'absent' : score !== after.decidedAt ? 'mismatch'
        : await read(after, subjectRef) ? 'match' : 'invariant';
    }
    const selected = access.dispositionPage(subjectRef, after, limit + 1);
    const rows: Extract<PeopleDispositionEpisodesResult, { status: 'ready' }>['rows'] = [];
    for (const { member: sourceRef, score: decidedAt } of selected.slice(0, limit)) {
      actor.signal?.throwIfAborted();
      const cursor = { sourceRef, decidedAt };
      const entry = await read(cursor, subjectRef);
      rows.push(entry ? { status: 'ready', entry } : { status: 'invariant', cursor });
    }
    await current();
    return { status: 'ready', cursorState, rows, hasMore: selected.length > limit };
  };
}
