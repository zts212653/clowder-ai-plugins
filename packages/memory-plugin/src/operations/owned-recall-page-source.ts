import type {
  CueInvocationAdmission,
  CueRecallSourceView,
  MemoryRecallPageSourcePort,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { MatterMemoryService } from '../matters/MatterMemoryService.js';
import type { RecallPageSources } from './cue-recall-page.js';
import { createMatterCueProjection } from './matter-cue-display.js';
import { createRecallCueSourceView } from './recall-cue-source-view.js';

type CueView = Parameters<typeof createRecallCueSourceView>[0];
type RecallReplies = Awaited<ReturnType<MemoryRecallPageSourcePort['readRecallReplies']>>;
type Invocation = { threadId: string; invocationId: string };
type CueMetadata = Parameters<MemoryRecallPageSourcePort['readRecallCueMetadata']>[0];
const denied = { status: 403, error: 'Forbidden' } as const;
const missing = { status: 404, error: 'Invocation not found in thread' } as const;
const unavailable = (
  kind: string,
  sourceUnavailableReason?: CueRecallSourceView['sourceUnavailableReason'],
): CueRecallSourceView => ({
  kind,
  href: null,
  titleStatus: 'unavailable',
  ...(sourceUnavailableReason ? { sourceUnavailableReason } : {}),
});

/** Owner projection over neutral conversation services and the plugin's existing memory stores. */
export function createOwnedRecallPageSource(options: {
  db: Database.Database;
  owner: string;
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'> &
    Partial<Pick<MemoryHostPorts['memorySource'], 'canReadThread'>>;
  threads: Pick<ModulePluginHostShape['threads'], 'list' | 'get' | 'readMessages' | 'history' | 'invocationBinding'>;
  messaging: Pick<ModulePluginHostShape['messaging'], 'get' | 'readPublished'>;
  members?: Pick<NonNullable<ModulePluginHostShape['members']>, 'list'>;
  profile: CueView['profile'];
  events: CueView['events'];
  people?: CueView['people'];
  readConversationMessage?: MemoryHostPorts['memorySource']['readMessage'];
  taste?: CueView['taste'];
  tasteProposals?: CueView['tasteProposals'];
  matter?: Pick<MatterMemoryService, 'readReceipt'>;
  readThreadOverview?: (threadId: string) => Promise<{ threadId: string; title: string; revision: string } | null>;
}) {
  const { db, owner, source, threads, messaging, members, tasteProposals, matter, readThreadOverview } = options;
  const ledger = new MemoryCueEpisodeStore(db);
  const readMatterCue = matter && createMatterCueProjection(ledger, matter);
  const indexedThreads = db
    .prepare<[string], string | null>(`
    SELECT thread_id FROM recall_events
    UNION SELECT thread_id FROM memory_cue_events WHERE owner_user_id = ?
  `)
    .pluck();

  async function currentOwner() {
    const caller = await source.caller();
    return caller.userId === owner && caller.viewer.type === 'user' ? caller : null;
  }

  async function liveThread(threadId: string, includeIndexedSystem = false) {
    const candidates = await threads.list({ threadIds: [threadId] });
    if (!candidates.some(({ id }) => id === threadId)) return null;
    const thread = await threads.get(threadId);
    return thread?.createdBy === owner || (includeIndexedSystem && thread?.createdBy === 'system') ? thread : null;
  }

  async function invocationAccess({ threadId, invocationId }: Invocation): Promise<CueInvocationAdmission> {
    if (!threads.invocationBinding) return { status: 503, error: 'Invocation resolver unavailable' };
    if (!(await liveThread(threadId, true))) return denied;
    const binding = await threads.invocationBinding(invocationId);
    await source.assertCurrent();
    if (binding.kind === 'foreign' || (binding.kind === 'owned' && binding.threadId !== threadId)) return denied;
    if (binding.kind !== 'owned') return missing;
    // An authenticated invocation's owner/thread proof grants no new cat authority.
    return { status: 200, consumerCatIds: [] };
  }

  function presentedCue({
    threadId,
    invocationId,
    cueId,
    resolverFamily,
    sourceAnchor,
    sourceRevision,
    consumerCatId,
  }: CueMetadata) {
    return ledger
      .listByInvocation(owner, threadId, invocationId)
      .find(
        (event) =>
          event.axis === 'consumption' &&
          event.consumptionOutcome === 'presented' &&
          event.cueId === cueId &&
          event.resolverFamily === resolverFamily &&
          event.consumerCatId === consumerCatId &&
          event.sourceAnchor === sourceAnchor &&
          event.sourceRevision === sourceRevision,
      );
  }

  async function readTasteMetadata({ threadId, invocationId, ...cue }: CueMetadata) {
    if (!presentedCue({ threadId, invocationId, ...cue })) return unavailable('taste');
    const view = await baselineView(threadId, cue);
    await source.assertCurrent();
    return view ?? unavailable('taste');
  }

  async function listRecallThreads() {
    if (!(await currentOwner())) throw new Error('Owner required');
    const ids = indexedThreads.all(owner).filter((id): id is string => !!id && id.length <= 500 && id === id.trim());
    const visible: Array<{ id: string; title: string; shared: boolean }> = [];
    for (let offset = 0; offset < ids.length; offset += 250) {
      const page = await threads.list({ threadIds: ids.slice(offset, offset + 250) });
      await source.assertCurrent();
      visible.push(
        ...page.flatMap((thread) =>
          thread.createdBy === owner || thread.createdBy === 'system'
            ? [{ id: thread.id, title: thread.title?.trim() || '未命名对话', shared: thread.createdBy === 'system' }]
            : [],
        ),
      );
    }
    return visible;
  }

  const port: RecallPageSources = {
    async listRecallThreads() {
      return (await listRecallThreads()).flatMap(({ id, title, shared }) => (shared ? [] : [{ id, title }]));
    },
    listRecallPageThreads: listRecallThreads,
    async admitRecallThreadEvents({ threadId }) {
      const caller = await currentOwner();
      if (!caller) return null;
      const thread = await liveThread(threadId, true);
      if (!thread) return null;
      await source.assertCurrent();
      return { includeMatter: caller.privateOwnerAccess === true, shared: thread.createdBy === 'system' };
    },
    async readRecallThread({ threadId }) {
      if (!(await currentOwner())) return null;
      const thread =
        source.canReadThread && options.readConversationMessage
          ? (await source.canReadThread(threadId))
            ? await threads.get(threadId)
            : null
          : await liveThread(threadId, true);
      await source.assertCurrent();
      return thread ? { title: thread.title?.trim() || undefined } : null;
    },
    async readRecallMessage({ threadId, messageId, requireOwnerAuthorship }) {
      const caller = await currentOwner();
      if (!caller?.privateOwnerAccess) return false;
      if (options.readConversationMessage) {
        const message = await options.readConversationMessage(threadId, messageId);
        await source.assertCurrent();
        return Boolean(
          message && (!requireOwnerAuthorship || (message.author.kind === 'user' && message.author.userId === owner)),
        );
      }
      if (!(await liveThread(threadId, true))) return false;
      const message = await messaging.get(messageId);
      await source.assertCurrent();
      return (
        message?.threadId === threadId &&
        message.id === messageId &&
        message.userId === owner &&
        (!requireOwnerAuthorship ||
          (message.from?.kind === 'user' &&
            message.from.userId === owner &&
            (message.deliveryStatus === undefined || message.deliveryStatus === 'delivered')))
      );
    },
    async readRecallReplies({ threadId, limit }) {
      const readPublished = messaging.readPublished?.bind(messaging);
      if (!(await currentOwner()) || !readPublished || !(await liveThread(threadId, true)))
        throw new Error('Reply projection unavailable');
      const rows = await threads.readMessages(threadId, { limit });
      const replies: Array<RecallReplies[number]> = [];
      for (let offset = 0; offset < rows.length; offset += 8) {
        await source.assertCurrent();
        replies.push(
          ...(await Promise.all(
            rows.slice(offset, offset + 8).map(async (row) => {
              const position = { id: row.id, timelineOrderAt: row.timestamp };
              if (row.sender.kind !== 'cat') return position;
              const message = await readPublished({ threadId, messageId: row.id });
              if (!message || message.userId !== owner || message.threadId !== threadId || message.id !== row.id)
                return position;
              return {
                id: message.id,
                catId: message.catId,
                timestamp: message.timestamp,
                timelineOrderAt: message.publication.timelineOrderAt,
                extra: { stream: message.extra?.stream, isExplicitPost: message.publication.explicitPost },
              };
            }),
          )),
        );
      }
      if (!(await liveThread(threadId, true))) throw new Error('Reply projection revoked');
      await source.assertCurrent();
      return replies;
    },
    async readRecallProfileNames({ relationshipKey }) {
      if (!(await currentOwner())?.privateOwnerAccess) return [];
      const registered = (await members?.list()) ?? [];
      await source.assertCurrent();
      return registered.flatMap((member) =>
        member.relationshipKey === relationshipKey ? [member.nickname || member.displayName] : [],
      );
    },
    async readRecallCueMetadata(input) {
      const { threadId, invocationId, resolverFamily, sourceAnchor, sourceRevision, consumerCatId } = input;
      const caller = await currentOwner();
      if (
        !caller ||
        ((resolverFamily === 'matter' || resolverFamily === 'taste' || resolverFamily === 'person_entity') &&
          !caller.privateOwnerAccess)
      )
        return unavailable(resolverFamily, 'scope_revoked');
      const access = await invocationAccess({ threadId, invocationId });
      if (access.status !== 200)
        return unavailable(resolverFamily, access.status === 403 ? 'scope_revoked' : undefined);
      if (resolverFamily === 'taste') return readTasteMetadata(input);
      if (resolverFamily === 'matter' && readMatterCue) {
        const result = await readMatterCue({
          scope: { ownerUserId: owner, threadId, invocationId },
          consumerCatId,
          anchor: sourceAnchor,
          revision: sourceRevision,
          cueId: input.cueId,
          publicReply: caller.publicReply,
        });
        await source.assertCurrent();
        return result.status === 'metadata'
          ? result.view
          : unavailable(resolverFamily, 'invalidationReason' in result ? result.invalidationReason : undefined);
      }
      const witness = presentedCue(input);
      if (!witness) return unavailable(resolverFamily);
      if (resolverFamily === 'person_entity') {
        const view = await baselineView(threadId, input);
        await source.assertCurrent();
        return view ?? unavailable(resolverFamily);
      }
      if (resolverFamily === 'thread_overview' && readThreadOverview && sourceAnchor.startsWith('thread-overview:')) {
        const overviewThread = sourceAnchor.slice('thread-overview:'.length);
        const overview = await readThreadOverview(overviewThread);
        await source.assertCurrent();
        if (overview?.threadId !== overviewThread) return unavailable(resolverFamily);
        if (overview.revision !== sourceRevision) return unavailable(resolverFamily, 'source_corrected');
        return { kind: resolverFamily, title: overview.title, href: '/thread/' + encodeURIComponent(overviewThread) };
      }
      return unavailable(resolverFamily);
    },
  };

  const history = threads.history?.bind(threads);
  const viewDeps = {
    owner,
    profile: options.profile,
    events: options.events,
    people: options.people,
    taste: options.taste,
    tasteProposals,
    readEventNavigation:
      history &&
      (async ({ threadId, messageId }: { threadId: string; messageId: string }) => {
        const result = await history(threadId, { kind: 'navigation', messageId });
        return result.kind === 'navigation' && result.target !== null;
      }),
  };
  const baselineView = createRecallCueSourceView({ ...viewDeps, native: port });
  function createOwnerView(userId: string): ReturnType<typeof createRecallCueSourceView> {
    return async (threadId, cue, invocationId) => {
      if (userId !== owner) return unavailable(cue.resolverFamily, 'scope_revoked');
      if (cue.resolverFamily === 'taste' || cue.resolverFamily === 'person_entity')
        return invocationId
          ? port.readRecallCueMetadata({
              threadId,
              invocationId,
              cueId: cue.cueId,
              resolverFamily: cue.resolverFamily,
              sourceAnchor: cue.sourceAnchor,
              sourceRevision: cue.sourceRevision,
              consumerCatId: cue.consumerCatId,
            })
          : unavailable(cue.resolverFamily);
      const caller = await currentOwner();
      if (!caller?.privateOwnerAccess || !(await liveThread(threadId, true)))
        return unavailable(cue.resolverFamily, 'scope_revoked');
      const view = await baselineView(threadId, cue);
      await source.assertCurrent();
      return view;
    };
  }

  return {
    port,
    createOwnerView,
    async tryReadTaste(
      userId: string,
      ...[threadId, cue, invocationId]: Parameters<ReturnType<typeof createRecallCueSourceView>>
    ): Promise<CueRecallSourceView | undefined> {
      if (cue.resolverFamily !== 'taste' || !options.taste) return undefined;
      if (userId !== owner || !(await currentOwner())?.privateOwnerAccess) return unavailable('taste', 'scope_revoked');
      if (!invocationId || !threads.invocationBinding) return undefined;
      const binding = await threads.invocationBinding(invocationId);
      await source.assertCurrent();
      if (binding.kind !== 'owned')
        return binding.kind === 'foreign' ? unavailable('taste', 'scope_revoked') : undefined;
      if (binding.threadId !== threadId) return unavailable('taste', 'scope_revoked');
      const thread = await liveThread(threadId);
      await source.assertCurrent();
      if (!thread) return undefined;
      return readTasteMetadata({
        threadId,
        invocationId,
        resolverFamily: cue.resolverFamily,
        cueId: cue.cueId,
        sourceAnchor: cue.sourceAnchor,
        sourceRevision: cue.sourceRevision,
        consumerCatId: cue.consumerCatId,
      });
    },
    async admitCueInvocation(invocation: Invocation): Promise<CueInvocationAdmission> {
      return (await currentOwner()) ? invocationAccess(invocation) : denied;
    },
  };
}
