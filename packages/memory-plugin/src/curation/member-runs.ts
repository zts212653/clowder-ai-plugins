import type { DetachedMemberRunResult, PluginMemberRunsHost } from '@clowder-ai/plugin-sdk';

export interface CurationMemberRuns {
  describeMember(input: { catId: string }): Promise<{ modelLabel: string; curationAvailable: boolean }>;
  resolveProvider(input: { threadId: string; curatorCatId: string }): Promise<{ identity: string; modelId: string }>;
  invokeNative(input: {
    threadId: string;
    curatorCatId: string;
    providerIdentity: string;
    prompt: string;
    instructions: string;
    sessionId?: string;
  }): Promise<DetachedMemberRunResult>;
}

export function curationMemberRuns(
  host: PluginMemberRunsHost,
  readOpeningContext: (catId: string) => Promise<{ capsule: string | null; pointers?: string }>,
): CurationMemberRuns {
  return {
    async describeMember(input) {
      const { modelLabel, available } = await host.describe(input);
      return { modelLabel, curationAvailable: available };
    },
    resolveProvider: ({ curatorCatId, ...input }) => host.resolve({ ...input, catId: curatorCatId }),
    async invokeNative({ curatorCatId, ...input }) {
      const { capsule, pointers } = await readOpeningContext(curatorCatId);
      return host.run({
        ...input,
        catId: curatorCatId,
        ...(pointers && { instructions: [input.instructions, pointers].filter(Boolean).join('\n\n') }),
        openingContext: capsule,
      });
    },
  };
}
