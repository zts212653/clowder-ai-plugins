import type { PluginActionContext, PluginMessagingHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import { checkDiscoveryLifetime } from '../knowledge-discovery.js';

type Lifetime = { signal?: AbortSignal; deadlineAt?: number };

/** Current work context from the authenticated turn and ordinary conversation facts. */
export function createCuePreparationContext(options: {
  ownerUserId: string;
  threads: Pick<PluginThreadHost, 'get' | 'history' | 'scopedTimeline' | 'activeInvocation'>;
  messaging: Pick<PluginMessagingHost, 'get'>;
}) {
  const { threads, messaging } = options;
  const active = (caller?: PluginActionContext): caller is PluginActionContext & { originTriggerMessageId: string } =>
    caller !== undefined && caller.catId !== 'user' && caller.userId === options.ownerUserId &&
    caller.ownerAuthProvenance === 'strict' && caller.producerKind === 'invocation' && Boolean(caller.originTriggerMessageId);
  const checkpoint = async (caller: PluginActionContext, lifetime: Lifetime) => {
    checkDiscoveryLifetime(lifetime);
    caller.signal?.throwIfAborted();
    await caller.assertCurrent();
    caller.signal?.throwIfAborted();
    checkDiscoveryLifetime(lifetime);
  };

  return {
    async current(caller: PluginActionContext | undefined, lifetime: Lifetime = {}) {
      if (!active(caller) || !threads.scopedTimeline || !threads.history || !threads.activeInvocation) return null;
      await checkpoint(caller, lifetime);
      const { originTriggerMessageId: sourceMessageId, threadId, userId } = caller;
      const [thread, source, timeline, live] = await Promise.all([
        threads.get(threadId),
        messaging.get(sourceMessageId),
        threads.history(threadId, { kind: 'timeline', selection: { kind: 'exact', messageIds: [sourceMessageId] } }),
        threads.activeInvocation(),
      ]);
      await checkpoint(caller, lifetime);
      if (thread?.id !== threadId || thread.createdBy !== userId || !thread.projectRef ||
        source?.id !== sourceMessageId || source.threadId !== threadId || source.userId !== userId ||
        source.deliveryStatus === 'canceled' || timeline.kind !== 'timeline' || timeline.access !== 'allowed' ||
        !timeline.messages.some((message) => message?.threadId === threadId && message.messageId === sourceMessageId) ||
        !live || !Number.isSafeInteger(live.contextEpoch) || live.contextEpoch < 1) return null;
      return { sourceMessageId, contextEpoch: live.contextEpoch, projectPath: thread.projectRef };
    },
    async hasHtmlOutput(caller: PluginActionContext | undefined, lifetime: Lifetime = {}) {
      if (!active(caller) || !threads.activeInvocation) return false;
      await checkpoint(caller, lifetime);
      const live = await threads.activeInvocation();
      await checkpoint(caller, lifetime);
      return live?.richBlockKinds.includes('html_widget') ?? false;
    },
  };
}

export type CuePreparationContext = ReturnType<typeof createCuePreparationContext>;
