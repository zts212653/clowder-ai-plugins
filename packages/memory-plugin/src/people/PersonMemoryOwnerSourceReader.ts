import type {
  MaterializationAuthority,
  OwnerMessageSourceCoordinate,
  OwnerMessageSourceResult,
  PersonIdentity,
  PersonMemorySourceRef,
} from '@clowder-ai/plugin-memory-contract/people';
import {
  hasHistoricalBodyApproval,
  sourceProofRejection,
  storedOwnerActionTime,
} from './person-memory-owner-source-provenance.js';

export type PersonMemoryOwnerSourceItem = Pick<PersonIdentity, 'ownerUserId' | 'sourceRefs' | 'typedProvenance'> & {
  materializedBy?: MaterializationAuthority;
  personId?: string;
  claimId?: string;
  eventId?: string;
  supersedesClaimId?: string;
  amendsEventId?: string;
  recordedAt?: number;
};

export interface OwnerArtifactResolution {
  digest: string;
  boundedText: string;
}

export interface PersonMemoryOwnerSourceReaderDeps {
  /** Host verifies exact coordinates against the active owner, authorship, visibility and current thread ACL. */
  readOwnerMessage(input: OwnerMessageSourceCoordinate): Promise<OwnerMessageSourceResult>;
  readOwnerArtifact?(input: { artifactLocator: string }): Promise<OwnerArtifactResolution | null>;
}

export class PersonMemoryOwnerSourceReader {
  constructor(private readonly deps: PersonMemoryOwnerSourceReaderDeps) {}

  async read(ownerUserId: string, item: PersonMemoryOwnerSourceItem, onUnavailable?: (reason: string) => void) {
    const reject = (reason: string) => {
      onUnavailable?.(reason);
      return { status: 'unavailable' as const };
    };
    if (item.ownerUserId !== ownerUserId) return reject('item_owner_mismatch');
    if (item.materializedBy?.kind === 'owner_memory_action') {
      const expectedItemId =
        item.supersedesClaimId ?? item.amendsEventId ?? item.claimId ?? item.eventId ?? item.personId;
      const time = storedOwnerActionTime(ownerUserId, item.materializedBy, expectedItemId);
      if (time === null) return reject('owner_action_unverified');
      return {
        status: 'ready' as const,
        sources: [{ kind: 'owner_action' as const, label: '你在记忆页修改', occurredAt: time, canOpen: false as const }],
      };
    }

    const refs = new Map<string, PersonMemorySourceRef>();
    const addRef = (ref: PersonMemorySourceRef) => refs.set(`${ref.threadId}\0${ref.messageId}`, ref);
    if (item.typedProvenance) {
      const historicalBody = hasHistoricalBodyApproval(item, ownerUserId);
      const readArtifact = this.deps.readOwnerArtifact?.bind(this.deps);
      for (const source of item.typedProvenance.sources) {
        if (source.ownerUserId !== ownerUserId) return reject('invalid_source_owner');
        const ref = source.kind === 'message_text' || source.kind === 'message_attachment'
          ? source.sourceRef
          : source.confirmationSourceRef;
        const message = await this.readMessage(
          ref, source.kind === 'message_attachment' ? source.attachmentLocator : undefined,
        );
        if (message.status === 'unavailable') return reject(message.reason);
        const invalid = await sourceProofRejection(source, message, historicalBody, readArtifact);
        if (invalid) return reject(invalid);
        addRef(ref);
      }
    } else {
      item.sourceRefs.forEach(addRef);
    }
    if (!refs.size) return reject('source_refs_missing');

    const sources = [];
    for (const ref of refs.values()) {
      // Refresh visibility after all typed proof checks and artifact reads have finished.
      const message = await this.readMessage(ref);
      if (message.status === 'unavailable') return reject(message.reason);
      sources.push({
        kind: 'message' as const,
        threadId: ref.threadId,
        messageId: ref.messageId,
        title: message.title?.trim() || null,
        occurredAt: message.occurredAt,
        speaker: '你',
        canOpen: true as const,
      });
    }
    return { status: 'ready' as const, sources };
  }

  private async readMessage(
    { threadId, messageId }: PersonMemorySourceRef,
    attachmentLocator?: OwnerMessageSourceCoordinate['attachmentLocator'],
  ): Promise<OwnerMessageSourceResult> {
    const result = await this.deps.readOwnerMessage({ threadId, messageId, ...(attachmentLocator ? { attachmentLocator } : {}) });
    if (result.status === 'ready' && (result.threadId !== threadId || result.messageId !== messageId)) {
      return { status: 'unavailable', reason: 'message_thread_changed' };
    }
    return result;
  }
}
