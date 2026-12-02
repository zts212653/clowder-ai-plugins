export interface PluginUsageFilter {
  readonly threadId?: string;
  readonly catId?: string;
  /** Inclusive time bounds in Unix milliseconds. */
  readonly sinceMs?: number;
  readonly untilMs?: number;
  /** Opaque continuation for the same owner and filters. */
  readonly cursor?: string;
  /** 1–200. Defaults to 100. */
  readonly limit?: number;
}

export interface PluginInvocationToolCounts {
  readonly native: number;
  readonly mcp: number;
  readonly skill: number;
}

/** Provider-reported usage fields. Absent values are unknown. */
export interface PluginInvocationTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly cacheCreation5mTokens?: number;
  readonly cacheCreation1hTokens?: number;
  readonly costUsd?: number;
  readonly costEstimated?: boolean;
  readonly durationMs?: number;
  readonly durationApiMs?: number;
  readonly numTurns?: number;
  readonly contextWindowSize?: number;
  readonly lastTurnInputTokens?: number;
  readonly isCumulativeUsage?: boolean;
  readonly contextUsedTokens?: number;
  readonly contextResetsAtMs?: number;
}

export interface PluginInvocationUsageRow {
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly model: string;
  readonly provider: string;
  readonly carrier: string;
  readonly accountRef?: string;
  readonly intent: 'execute' | 'ideate' | 'compact';
  readonly status: 'succeeded' | 'failed' | 'canceled';
  readonly usage: PluginInvocationTokenUsage;
  readonly toolCounts?: PluginInvocationToolCounts;
  readonly recordedAt: number;
}

export interface PluginUsageHost {
  /** Rows are ordered oldest first, one row per (invocationId, catId). Follow
   * nextCursor even when items is empty. Requires an authenticated owner request. */
  listInvocations(filter: PluginUsageFilter): Promise<{
    readonly items: readonly PluginInvocationUsageRow[];
    readonly nextCursor?: string;
  }>;
}
