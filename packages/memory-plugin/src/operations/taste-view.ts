import type { TasteObservatorySnapshot } from '@clowder-ai/plugin-memory-contract/governance';
import {
  type MemoryTasteBrowseSourcePort,
  tasteBrowseApprovalFactsSchema,
  tasteBrowseCorrectionFactsSchema,
  tasteBrowseProvenanceFactsSchema,
  tasteBrowseThreadFactsSchema,
  tasteViewDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/taste';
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
  repository: TasteRepository;
  lifecycle: Pick<TasteMemoryLifecycleStore, 'candidateFor' | 'isReadable'>;
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>;
  native: MemoryTasteBrowseSourcePort;
  readObservatory?(includePrivate: boolean): Promise<TasteObservatorySnapshot | null>;
}) {
  const { owner, repository, lifecycle, source, native, readObservatory } = deps;
  return async (value: unknown) => {
    const request = tasteViewDispatchSchema.parse(value);
    const caller = await source.caller();
    if (caller.userId !== owner || caller.viewer.type !== 'user' || !(await native.admitTasteBrowse(request))) {
      throw new Error('taste_view_access_denied');
    }
    await source.assertCurrent();
    const privateAccess = caller.privateOwnerAccess ?? false;
    const { publicationStatus } = request.input;
    const visible = (memory: TasteMemoryReadResult) =>
      publicationStatus === 'published' || memory.visibility === 'private';

    const readStats = () => readObservatory?.(privateAccess).catch(() => null);
    const titles = new Map<string, Promise<{ title: string | null; threadId?: string }>>();
    function threadView(threadId: string) {
      const cached = titles.get(threadId);
      if (cached) return cached;
      const next = native
        .readTasteBrowseThread({ threadId })
        .then((value) => {
          const thread = tasteBrowseThreadFactsSchema.parse(value);
          return thread?.threadId === threadId
            ? { title: thread.title?.trim() || '对话 · 标题没有记录下来', threadId }
            : { title: null };
        })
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
      const corrections = tasteBrowseCorrectionFactsSchema
        .parse(await native.listTasteBrowseCorrections({ sourcePath: memory.sourcePath }))
        .map(({ target, ...rest }) => ({
          ...rest,
          expectedRevision: target.expectedRevision,
          reason: target.reason,
          suggestedPatch: target.suggestedPatch,
        }));
      const approval = await readApproval(memory, native);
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
      const fact = proposalId
        ? tasteBrowseProvenanceFactsSchema.parse(
            await native.readTasteBrowseProvenance({ sourcePath: memory.sourcePath, proposalId }),
          )
        : { state: 'not_recorded' as const };
      await source.assertCurrent();
      return 'state' in fact
        ? { status: fact.state, title: null, canOpen: false }
        : { status: 'ready', canOpen: true, ...fact };
    }
    const candidate = lifecycle.candidateFor(owner, memory.sourcePath, memory.revision);
    const entry = await project(memory, candidate, async () =>
      (await readStats())?.entries.find((row) => row.sourcePath === memory.sourcePath),
    );
    await source.assertCurrent();
    return entry;
  };
}

async function readApproval(memory: TasteMemoryReadResult, native: MemoryTasteBrowseSourcePort) {
  const proposalId = memory.payload.proposalId;
  if (!proposalId) return { status: 'not_recorded' as const };
  try {
    const facts = tasteBrowseApprovalFactsSchema.parse(
      await native.readTasteBrowseApproval({ sourcePath: memory.sourcePath, proposalId }),
    );
    if (facts) {
      const { cardRef } = facts;
      return {
        status: 'approved' as const,
        proposedAt: facts.createdAt,
        approvedAt: facts.approvedAt,
        ...(cardRef
          ? { href: `/thread/${encodeURIComponent(cardRef.threadId)}?message=${encodeURIComponent(cardRef.messageId)}` }
          : {}),
      };
    }
  } catch {
    // Proposal metadata unavailable does not hide the underlying Taste memory.
  }
  return { status: 'unavailable' as const };
}
