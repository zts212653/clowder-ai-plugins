import type { TurnInitPayload, TurnInitResult } from '@clowder-ai/plugin-contract';
import {
  HUMAN_DISPOSITION_REASON_CORRECTIONS,
  type MemoryPeopleSubjectPort,
  isHumanDispositionEnvelopeEligible,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { EntityRegistryStore } from '../entity/EntityRegistry.js';
import { createPrivatePeopleDispositionEntryRead } from '../people/people-disposition-entry-read.js';
import { extractCandidatePhrases } from '../people/people-lexical-phrases.js';
import type { createPrivatePeopleStore } from '../people/people-private-store.js';
import { normalizeCandidatePhrase } from '../people/people-registered-target.js';
import { createPeopleSubjectMatcher } from './people-subject.js';

type ReadEntityProposals = (
  owner: string,
  state: 'pending' | 'rejected',
) => ReturnType<MemoryPeopleSubjectPort['listEntityProposals']>;

export function createPrivatePeopleFeedbackContext(
  store: ReturnType<typeof createPrivatePeopleStore>,
  registry: Pick<EntityRegistryStore, 'resolveExactAlias'>,
  listEntityProposals: ReadEntityProposals,
  owner: string,
  displayName?: string,
) {
  return async (input: TurnInitPayload, caller?: PluginActionContext): Promise<TurnInitResult['fragments']> => {
    if (!caller || caller.producerKind !== 'invocation' || caller.catId === 'user' ||
      owner !== input.ownerUserId || caller.userId !== owner ||
      caller.catId !== input.catId || caller.threadId !== input.threadId || caller.invocationId !== input.invocationId ||
      caller.originTriggerMessageId !== input.triggerMessage.id || input.triggerMessage.origin !== 'human' ||
      input.turnSignals?.routeOrigin !== 'interactive') return [];
    const current = async () => {
      caller.signal?.throwIfAborted();
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
    };
    await current();
    const access = store.forOwner(owner, current);
    const readEntry = createPrivatePeopleDispositionEntryRead(owner, access);
    const subjectMatch = createPeopleSubjectMatcher(registry, {
      async caller() {
        return { userId: owner, viewer: { type: 'cat', catId: caller.catId },
          threadId: caller.threadId, invocationId: caller.invocationId };
      },
      assertCurrent: current,
    }, {
      async get(key) { return access.get(key); },
      async members(key) { return access.ordered(key).map(({ member }) => member); },
    }, {
      ...access.write,
      async listPendingCandidates() { return access.ordered({ family: 'pending' }).reverse().map(({ member }) => member); },
      async listSuppressedCandidates({ normalizedSubject }) {
        return access.ordered({ family: 'suppressionSubject', id: normalizedSubject }).map(({ member }) => member);
      },
      listEntityProposals: ({ state }) => listEntityProposals(owner, state === 'pending' ? 'pending' : 'rejected'),
    });
    const { completeSegments, phrases } = extractCandidatePhrases(input.triggerMessage.text);
    const subjects = new Map<string, string>();
    for (const phrase of [...completeSegments, ...phrases]) {
      const normalized = normalizeCandidatePhrase(phrase);
      if (normalized && !subjects.has(normalized)) subjects.set(normalized, phrase);
      if (subjects.size === 50) break;
    }
    const corrections: string[] = [];
    const roots = new Set<string>();
    for (const phrase of subjects.values()) {
      caller.signal?.throwIfAborted();
      const match = await subjectMatch(phrase);
      if (!match) continue;
      const { opaqueLineageHandle: subjectRef, currentOpaqueSupersessionHandle: supersession } = match.binding;
      if (roots.has(subjectRef)) continue;
      const episode = match.candidate.humanDispositionLedgerEntry?.episode;
      if (match.candidate.state !== 'rejected' || !episode) continue;
      const entry = await readEntry({ sourceRef: episode.sourceRef, decidedAt: episode.decidedAt }, subjectRef);
      const envelope = entry?.envelope;
      if (!envelope || envelope.invalidator.kind !== 'source_superseded' ||
        entry.episode.proposalId !== match.binding.currentOpaqueProposalHandle) continue;
      roots.add(subjectRef);
      if (!isHumanDispositionEnvelopeEligible(envelope, {
        subjectRef,
        proposalLineage: { status: 'verified', rootProposalId: subjectRef },
        now: Date.now(),
        invalidatorTruth: {
          kind: 'source_superseded', status: 'verified', supersessionKey: supersession,
          superseded: envelope.invalidator.supersessionKey !== supersession,
        },
      })) continue;
      const reason = envelope.feedback.reasonCode;
      corrections.push(`- scope=exact_subject reason=${reason} correction=${HUMAN_DISPOSITION_REASON_CORRECTIONS[reason].correctionDirection}`);
      if (corrections.length === 3) break;
    }
    await current();
    if (!corrections.length) return [];
    const name = caller.ownerDisplayName || displayName || '会话所有者';
    return [{
      id: 'people-exact-subject-feedback', tier: 'context',
      text: '\n[human-disposition-feedback]\n' +
        `以下是${name}对当前 exact subject 的已验证定向反馈；只修正该 subject，不外推到 lane、其他 subject 或猫的整体判断：\n` +
        corrections.join('\n') + '\n[/human-disposition-feedback]',
    }];
  };
}
