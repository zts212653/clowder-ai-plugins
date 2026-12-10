import type { TasteObservatorySnapshot } from '@clowder-ai/plugin-memory-contract/governance';
import { tasteViewDispatchSchema } from '@clowder-ai/plugin-memory-contract/taste';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import type { openWorkerTasteProposals } from './taste-owned-proposals.js';
import { getExplicitApprovedTasteTriggerBySourcePath } from '../cue/ExplicitApprovedTasteTriggerCatalog.js';
import { F315_WORKSPACE_READABILITY_TASTE_BUNDLE_V1 } from '../cue/TasteTaskBundleCatalog.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import type { TasteMemoryReadResult } from '../taste/TasteMemoryReader.js';
import type { TasteRepository } from '../taste/TasteRepository.js';
import { readTasteMemoryById, visibleTasteMemories } from '../taste/taste-browse-reader.js';
import { tasteMemoryId } from '../taste/taste-memory-identity.js';

const unavailable = { status: 404, error: 'Unavailable' } as const;
const changed = { status: 409, error: 'Revision changed' } as const;

export function createTasteViewDispatch(deps: {
  owner: string;
  repository: TasteRepository & { publicationSource(): Promise<'no_git' | 'published' | 'not_published'> };
  lifecycle: Pick<TasteMemoryLifecycleStore, 'candidateFor' | 'isReadable'>;
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>;
  conversation: {
    threads: Pick<ModulePluginHostShape['threads'], 'get' | 'list'>;
    messaging: Pick<ModulePluginHostShape['messaging'], 'get'>;
    members?: Pick<NonNullable<ModulePluginHostShape['members']>, 'get'>;
  };
  proposals: Awaited<ReturnType<typeof openWorkerTasteProposals>>['browse'];
  readObservatory?(includePrivate: boolean): Promise<TasteObservatorySnapshot | null>;
}) {
  const { owner, repository, lifecycle, source, conversation, proposals, readObservatory } = deps;
  return async (value: unknown) => {
    const request = tasteViewDispatchSchema.parse(value);
    const caller = await source.caller();
    if (caller.userId !== owner || caller.viewer.type !== 'user') {
      throw new Error('taste_view_access_denied');
    }
    await source.assertCurrent();
    const privateAccess = caller.privateOwnerAccess ?? false;
    const publicationStatus = await repository.publicationSource();
    await source.assertCurrent();
    if (publicationStatus === 'no_git') {
      return request.operation === 'taste.view.list'
        ? { readStatus: 'ready', publicationStatus: 'not_published', entries: [], coverage: null, dimensionHints: null }
        : unavailable;
    }
    const visible = (memory: TasteMemoryReadResult) =>
      publicationStatus === 'published' || memory.visibility === 'private';

    const readStats = () => readObservatory?.(privateAccess).catch(() => null);
    const titles = new Map<string, Promise<{ title: string | null; threadId?: string }>>();
    function threadView(threadId: string) {
      const cached = titles.get(threadId);
      if (cached) return cached;
      const next = visibleThread(threadId)
        .then((thread) => thread ? { title: thread.title?.trim() || '对话 · 标题没有记录下来', threadId } : { title: null })
        .catch(() => ({ title: null }));
      titles.set(threadId, next);
      return next;
    }

    async function project(
      memory: TasteMemoryReadResult,
      takeawayCandidate: ReturnType<TasteMemoryLifecycleStore['candidateFor']>,
      readObservation: () =>
        | TasteObservatorySnapshot['entries'][number]
        | undefined
        | Promise<TasteObservatorySnapshot['entries'][number] | undefined>,
    ) {
      const corrections = proposals.corrections(owner, memory.sourcePath);
      const approval = await readApproval(memory);
      const observation = await readObservation();
      const named = observation?.namedDelivery;
      const searched = observation?.search;
      const recall = observation
        ? {
            namedDelivery: named
              ? {
                  counts: named.counts,
                  latest: named.latest
                    ? {
                        at: named.latest.presentedAt,
                        outcome: named.latest.outcome,
                        ...(await threadView(named.latest.threadId)),
                      }
                    : null,
                }
              : null,
            search: searched
              ? {
                  hits: searched.hits,
                  opened: searched.opened,
                  unverified: searched.unverified,
                  latest: searched.latest
                    ? {
                        at: searched.latest.recalledAt,
                        outcome: searched.latest.opened ? 'read' : 'not_read',
                        ...(await threadView(searched.latest.threadId)),
                      }
                    : null,
                }
              : null,
          }
        : null;

      const trigger = getExplicitApprovedTasteTriggerBySourcePath(memory.sourcePath);
      const { payload, sourcePath, revision, status, visibility } = memory;
      return {
        id: tasteMemoryId(sourcePath),
        revision,
        status,
        takeawayCandidate,
        pendingCorrectionCount: corrections.length,
        ...(request.operation === 'taste.view.detail' ? { correctionProposals: corrections } : {}),
        type: 'taste' as const,
        visibility,
        title: (payload.takeaway || payload.quotes[0] || '品味 · 原话没有记录下来').slice(0, 160),
        when: payload.when,
        quotes: payload.quotes,
        scene: payload.scene,
        takeaway: payload.takeaway ?? null,
        tags: payload.tags,
        dimension: payload.dimension ?? null,
        catId: payload.catId ?? null,
        whenRemembered: trigger
          ? `提到 ${trigger.triggerKey} 时点名递送这条品味`
          : F315_WORKSPACE_READABILITY_TASTE_BUNDLE_V1.sourcePaths.includes(sourcePath)
            ? '进入 F315 工作区可读性审查时点名递送'
            : '只在维度提示或猫主动检索时出现',
        approval,
        recall,
      };
    }

    if (request.operation === 'taste.view.list') {
      const memories = (await visibleTasteMemories(repository, owner, privateAccess, lifecycle))
        .filter(visible)
        .map((memory) => ({ memory, candidate: lifecycle.candidateFor(owner, memory.sourcePath, memory.revision) }));
      const stats = await readStats();
      const byPath = new Map(stats?.entries.map((entry) => [entry.sourcePath, entry]));
      const entries = await Promise.all(
        memories.map(({ memory, candidate }) => project(memory, candidate, () => byPath.get(memory.sourcePath))),
      );
      await source.assertCurrent();
      return {
        readStatus: stats ? 'ready' : 'partial',
        publicationStatus,
        entries,
        coverage: stats ? { unverified: stats.coverage.totalUnverified } : null,
        dimensionHints: stats?.dimensionHints ?? null,
      };
    }

    const { memoryId, revision } = request.input;
    const memory = await readTasteMemoryById(repository, owner, privateAccess, memoryId, lifecycle);
    await source.assertCurrent();
    if (!memory || !visible(memory)) return unavailable;
    if (revision !== undefined && revision !== memory.revision) return changed;

    if (request.operation === 'taste.view.source') {
      const proposalId = memory.payload.proposalId;
      if (!proposalId) return { status: 'not_recorded', title: null, canOpen: false };
      const proposal = proposals.approved(owner, { sourcePath: memory.sourcePath, proposalId });
      if (!proposal) return { status: 'unavailable', title: null, canOpen: false };
      if (!proposal.sourceMessageId) return { status: 'not_recorded', title: null, canOpen: false };
      const facts = await visibleMessage(proposal.threadId, proposal.sourceMessageId);
      if (!facts) {
        await source.assertCurrent();
        return { status: 'unavailable', title: null, canOpen: false };
      }
      const from = facts.message.from;
      const member = from?.kind === 'agent' ? await conversation.members?.get(from.catId) : null;
      const speaker = from?.kind === 'agent' ? member?.nickname || member?.displayName || '猫'
        : from?.kind === 'user' || (!from && facts.message.catId === null) ? '你'
        : from?.kind === 'system' ? '系统' : '外部来源';
      await source.assertCurrent();
      return {
        status: 'ready', canOpen: true, title: facts.thread.title?.trim() || null,
        threadId: facts.thread.id, messageId: facts.message.id, occurredAt: facts.message.timestamp, speaker,
      };
    }
    const candidate = lifecycle.candidateFor(owner, memory.sourcePath, memory.revision);
    const entry = await project(memory, candidate, async () =>
      (await readStats())?.entries.find((row) => row.sourcePath === memory.sourcePath),
    );
    await source.assertCurrent();
    return entry;

    async function visibleThread(threadId: string) {
      const thread = await conversation.threads.get(threadId);
      if (thread?.createdBy === owner || (thread?.createdBy === 'system' && threadId === 'default')) return thread;
      if (thread?.createdBy !== 'system') return null;
      return (await conversation.threads.list({ threadIds: [threadId] }))[0] ?? null;
    }

    async function visibleMessage(threadId: string, messageId: string) {
      const [thread, message] = await Promise.all([visibleThread(threadId), conversation.messaging.get(messageId)]);
      return thread && message?.userId === owner && message.threadId === threadId ? { thread, message } : null;
    }

    async function readApproval(memory: TasteMemoryReadResult) {
      const proposalId = memory.payload.proposalId;
      if (!proposalId) return { status: 'not_recorded' as const };
      try {
        const proposal = proposals.approved(owner, { sourcePath: memory.sourcePath, proposalId });
        if (proposal) {
          const card = proposal.cardMessageId && await visibleMessage(proposal.threadId, proposal.cardMessageId);
          return {
            status: 'approved' as const,
            proposedAt: proposal.createdAt,
            approvedAt: proposal.approvedAt,
            ...(card ? { href: '/thread/' + encodeURIComponent(card.thread.id) + '?message=' + encodeURIComponent(card.message.id) } : {}),
          };
        }
      } catch {
        // Proposal metadata unavailable does not hide the underlying Taste memory.
      }
      return { status: 'unavailable' as const };
    }
  };
}
