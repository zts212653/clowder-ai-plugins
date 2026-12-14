import type { ModulePluginHostShape, PluginRuntimeInfoHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';

export interface Storage {
  get(key: string): Promise<{ revision: number; value: unknown } | undefined>;
  compareAndSet(key: string, expected: number | null, value: unknown): Promise<{ applied: boolean; revision?: number }>;
}

export interface OwnerContext {
  kind: 'owner-http-request'; userId: string; pluginInstanceId: string; operation: 'read' | 'write';
  requestIdentity?: { requestId: string }; signal: AbortSignal; assertCurrent(): Promise<void>;
}

/** Versioned optional Host seam. Missing analysis capabilities leave drafts and manual handoff usable. */
export interface Host {
  pluginInstanceId: string; dataPath: string; storage: Storage;
  config: { get(key: string): Promise<unknown> }; secrets: { get(key: string): Promise<string | undefined> };
  runtimeInfo?: PluginRuntimeInfoHost;
  members?: ModulePluginHostShape['members'];
  threads?: Pick<PluginThreadHost, 'create' | 'get' | 'list'> &
    Partial<Pick<PluginThreadHost, 'readMessages' | 'getCats'>>;
  messaging?: Pick<ModulePluginHostShape['messaging'], 'send' | 'subscribe' | 'unsubscribe' | 'findSent'> &
    Partial<Pick<ModulePluginHostShape['messaging'], 'get'>>;
}

export type FeedbackKind = 'bug' | 'feat';

export interface Attachment {
  id: string; name: string; mime: string; sha256: string; base64: string;
}

export interface Report {
  kind?: FeedbackKind; title: string; body: string; attachments: Attachment[];
}

/** The AI analysis report the user may micro-adjust in the report view.
 * It never replaces `InternDraft.report`, which always stays the user's own
 * original description used by `prepare-analysis` / `analyze`. */
export interface GeneratedReport {
  title: string; body: string;
  /** digest(draft.report) the report was generated from; absent on legacy drafts. */
  basedOnDigest?: string;
  updatedAt: number;
}

export interface InternDraft {
  version: 1; id: string; owner: string; report: Report;
  generatedReport?: GeneratedReport;
  clientId?: string; createdAt: number; updatedAt: number;
}

export type StoredDraft = InternDraft | { deleted: true };
