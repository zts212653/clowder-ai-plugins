/** One authorized conversation session's persisted archive. */
export interface PluginSessionArchive {
  readonly threadId: string;
  readonly sessionId: string;
  readonly catId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sealedAt?: number;
  readonly status: 'active' | 'sealing' | 'sealed';
  readonly scope: 'home' | 'scoped' | 'watcher';
  readonly revision: string;
}

export interface PluginSessionArchiveList {
  readonly threadId: string;
  readonly limit: number;
  readonly before?: { readonly updatedAt: number; readonly sessionId: string };
}

export interface PluginSessionArchiveRead {
  readonly threadId: string;
  readonly sessionId: string;
  readonly revision: string;
  readonly limit: number;
  readonly cursor?: { readonly eventNo: number };
}

export type PluginSessionArchivePage =
  | { readonly status: 'missing' | 'changed' }
  | {
      readonly status: 'ready';
      /** Only text-bearing chat events, in canonical transcript order. */
      readonly events: readonly {
        readonly kind: 'text' | 'assistant' | 'user' | 'system';
        readonly content: string;
        readonly t: number;
        readonly eventNo: number;
        readonly invocationId?: string;
      }[];
      /** The next position in the underlying event stream. */
      readonly next?: { readonly eventNo: number };
    };
