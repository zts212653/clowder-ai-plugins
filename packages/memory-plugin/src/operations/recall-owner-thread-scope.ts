import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';

export function createRecallOwnerThreadScope(
  owner: string,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  threads: Pick<PluginThreadHost, 'list' | 'invocationBinding'>,
) {
  const binding = threads.invocationBinding?.bind(threads);
  if (!binding) return undefined;
  return {
    async list() {
      const caller = await source.caller();
      if (caller.userId !== owner || caller.viewer.type !== 'user') throw new Error('recall_owner_required');
      const threadIds: string[] = [];
      const sharedThreadIds: string[] = [];
      let before: { id: string; lastActiveAt: number } | undefined;
      for (;;) {
        await source.assertCurrent();
        const page = await threads.list({ limit: 50, ...(before ? { before } : {}) });
        for (const thread of page) {
          if (thread.createdBy === owner) threadIds.push(thread.id);
          else if (thread.createdBy === 'system') sharedThreadIds.push(thread.id);
        }
        const last = page.at(-1);
        if (!last || page.length < 50) return { threadIds, sharedThreadIds };
        before = { id: last.id, lastActiveAt: last.lastActiveAt };
      }
    },
    async ownsInvocation(threadId: string, invocationId: string) {
      if (!invocationId) return false;
      const result = await binding(invocationId);
      return result.kind === 'owned' && result.threadId === threadId;
    },
  };
}
