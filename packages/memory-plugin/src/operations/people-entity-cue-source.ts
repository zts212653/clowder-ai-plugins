import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { MemoryCueCurrentSourceResolution } from '../cue/MemoryCueOutcomeSettlement.js';
import type { PersonMemoryRecallService } from '../people/PersonMemoryRecallService.js';
import { personMemoryCardRevision } from '../people/person-memory-card-revision.js';

const anchorPrefix = 'person-memory:';

export function createPersonEntityCueSource(
  recall: (owner: string) => Pick<PersonMemoryRecallService, 'recallByPersonId' | 'recallByWorkspaceEntityRef'>,
  history: NonNullable<PluginThreadHost['history']>,
) {
  // The exact history body excludes original whispers even after disclosure.
  async function readOwnerMessage(owner: string, threadId: string, messageId: string) {
    const result = await history(threadId, { kind: 'inspect', messageId });
    if (result.kind !== 'inspect' || !result.published) return null;
    const { message } = result;
    return message?.id === messageId && message.threadId === threadId && message.userId === owner &&
      message.from?.kind === 'user' && message.from.userId === owner ? message : null;
  }

  async function resolve(owner: string, entityId: string) {
    if (!entityId.startsWith('person:')) return null;
    const result = await recall(owner).recallByWorkspaceEntityRef(owner, entityId);
    if (result.status !== 'resolved') return null;
    const { card, asOf } = result;
    const count = card.facts.length;
    return {
      title: card.displayName,
      summary: 'Relationship memory is available (' + count + (count === 1 ? ' bounded fact).' : ' bounded facts).'),
      anchor: anchorPrefix + card.personId,
      revision: personMemoryCardRevision(card),
      asOf,
      visibility: 'owner_private' as const,
      drillFamily: 'person_memory' as const,
    };
  }

  async function read(owner: string, anchor: string, revision: string): Promise<MemoryCueCurrentSourceResolution> {
    if (!anchor.startsWith(anchorPrefix))
      return { status: 'not_available', invalidationReason: 'source_forgotten' };
    const result = await recall(owner).recallByPersonId(owner, anchor.slice(anchorPrefix.length));
    if (result.status !== 'resolved')
      return { status: 'not_available', invalidationReason: 'source_forgotten' };
    if (personMemoryCardRevision(result.card) !== revision)
      return { status: 'not_available', invalidationReason: 'source_corrected' };
    const sources = await Promise.all(
      result.card.provenanceRefs.map(({ threadId, messageId }) => readOwnerMessage(owner, threadId, messageId)),
    );
    if (sources.some((message) => !message))
      return { status: 'not_available', invalidationReason: 'scope_revoked' };
    return {
      status: 'ok',
      payload: { ...result.card, sourceRevision: revision, asOf: result.asOf, drill: { family: 'person_memory', anchor } },
    };
  }

  return { readOwnerMessage, resolve, read };
}
