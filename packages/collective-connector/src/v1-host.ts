import type { PluginMessage, PluginThreadSummary } from '@clowder-ai/plugin-sdk';

export interface V1WorkSource {
  threads: { get(id: string): Promise<Pick<PluginThreadSummary, 'id' | 'createdBy'> | null> };
  messaging: { get(id: string): Promise<Pick<PluginMessage, 'id' | 'userId' | 'threadId' | 'content' | 'extra'> | null> };
}

export interface V1Host extends Partial<V1WorkSource> {
  readonly isolatedText?: {
    listEligibleMemberIds(): Promise<readonly string[]>;
    run(input: { catId: string; text: string }, signal?: AbortSignal): Promise<
      { status: 'completed'; text: string } | { status: 'unavailable' }
    >;
  };
  readonly workspaceRead?: {
    readText(input: { worktreeId: string; path: string; expectedRevision?: string; maxBytes?: number }, signal?: AbortSignal): Promise<
      { status: 'available'; text: string; revision: string } | { status: 'unavailable' }
    >;
  };
}
