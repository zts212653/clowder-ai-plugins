export interface DetachedMemberRunTarget {
  readonly threadId: string;
  readonly catId: string;
}

export interface DetachedMemberRunInput extends DetachedMemberRunTarget {
  readonly providerIdentity: string;
  readonly prompt: string;
  readonly instructions: string;
  readonly openingContext?: string | null;
  readonly sessionId?: string;
}

export interface DetachedMemberRunResult {
  readonly text: string;
  readonly success: boolean;
  readonly modelId: string;
  readonly sessionId?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
    readonly cacheReadTokens?: number;
  };
}

/** Host-approved run profile, bound to a live declared schedule. No tools or chat output. */
export interface PluginMemberRunsHost {
  describe(input: { readonly catId: string }): Promise<{ readonly modelLabel: string; readonly available: boolean }>;
  resolve(input: DetachedMemberRunTarget): Promise<{ readonly identity: string; readonly modelId: string }>;
  run(input: DetachedMemberRunInput): Promise<DetachedMemberRunResult>;
}
