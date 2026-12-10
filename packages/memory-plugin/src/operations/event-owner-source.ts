import type { MemoryEventPageSourcePort } from '@clowder-ai/plugin-memory-contract/proposals';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';

export function createEventOwnerSource(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'canReadThread' | 'assertCurrent'>,
  host: {
    threads: Pick<ModulePluginHostShape['threads'], 'get'>;
    messaging: Pick<ModulePluginHostShape['messaging'], 'get'>;
    members?: Pick<NonNullable<ModulePluginHostShape['members']>, 'get'>;
  },
): Required<Pick<MemoryEventPageSourcePort, 'readSource'>> {
  return {
    async readSource({ threadId, messageId }) {
      const unavailable = { status: 'unavailable' as const, sources: [] as [] };
      const { userId, viewer } = await source.caller();
      // The browser owner gets only a navigation coordinate and its attribution.
      if (viewer.type !== 'user' || !(await source.canReadThread(threadId))) return unavailable;
      const [thread, message] = await Promise.all([host.threads.get(threadId), host.messaging.get(messageId)]);
      if (!thread || (thread.createdBy !== userId && thread.createdBy !== 'system') ||
        !message || message.threadId !== threadId || message.userId !== userId) return unavailable;
      const from = message.from;
      const member = from?.kind === 'agent' ? await host.members?.get(from.catId) : undefined;
      const speaker = from?.kind === 'user' ? '你'
        : from?.kind === 'agent' ? member?.nickname || member?.displayName || '猫'
        : from?.kind === 'system' ? '系统' : '外部来源';
      await source.assertCurrent();
      return {
        status: 'ready',
        sources: [{
          label: thread.title?.trim() || '对话 · 标题没有记录下来',
          occurredAt: message.timestamp,
          speaker,
          canOpen: true,
          threadId,
          messageId,
        }],
      };
    },
  };
}
