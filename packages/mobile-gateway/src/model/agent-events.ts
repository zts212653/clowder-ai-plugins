/**
 * Upstream socket.io `agent_message` (room `thread:<id>`) → what the gateway does with it.
 * `invocationId` is the parent run (the `executionId` stop needs); `turnInvocationId` is the cat's
 * turn (the `expectedInvocationId` stop sends, so an old screen cannot stop a newer round).
 */

import type { ActivityEvent } from './status.js';

export interface AgentEvent {
  readonly type?: string;
  readonly catId?: string;
  readonly threadId?: string;
  readonly content?: string;
  readonly textMode?: 'append' | 'replace';
  readonly origin?: string;
  readonly messageId?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
  readonly invocationId?: string;
  readonly turnInvocationId?: string;
  readonly toolName?: string;
  readonly targetCatId?: string;
  readonly errorCode?: string;
  readonly errorDisposition?: 'transient' | 'terminal';
  readonly providerTeardown?: string;
}

export interface AgentEffect {
  readonly catId: string;
  readonly activity: ActivityEvent | null;
  /** Words of a reply as they arrive. */
  readonly text: { readonly content: string; readonly mode: 'append' | 'replace'; readonly streamKey: string } | null;
  /** The turn ended: re-read the thread's latest messages and the running executions. */
  readonly settle: boolean;
  /** Persisted post delivered via callback/cross-post: fetch message only, never hijack local activity or streams. */
  readonly persistedMessageId?: string;
}

export function agentEffect(m: AgentEvent, at: number, catName: (catId: string) => string): AgentEffect | null {
  const catId = m.catId;
  if (!catId || !m.type) return null;
  const isCallbackPost =
    m.origin === 'callback' || Boolean(m.extra && typeof m.extra === 'object' && 'crossPost' in m.extra && m.extra.crossPost);
  if (isCallbackPost) {
    return typeof m.messageId === 'string' && m.messageId
      ? { catId, activity: null, text: null, settle: false, persistedMessageId: m.messageId }
      : null;
  }
  const ids = { executionId: m.invocationId ?? null, invocationId: m.turnInvocationId ?? null };
  const none = { catId, activity: null, text: null, settle: false };
  switch (m.type) {
    case 'text':
      if (!m.content) return null;
      return {
        catId,
        activity: { type: 'text', at, ...ids },
        text: { content: m.content, mode: m.textMode === 'replace' ? 'replace' : 'append', streamKey: m.turnInvocationId ?? m.invocationId ?? '' },
        settle: false,
      };
    case 'tool_use':
      return { ...none, activity: { type: 'tool_use', at, ...(m.toolName ? { toolName: m.toolName } : {}), ...ids } };
    case 'status':
      // A teardown notice is plumbing, not what the cat is doing.
      if (m.providerTeardown || !m.content) return null;
      return { ...none, activity: { type: 'status', at, text: m.content, ...ids } };
    case 'a2a_handoff':
      if (!m.targetCatId) return null;
      return { ...none, activity: { type: 'handoff', at, catName: catName(m.targetCatId), ...ids } };
    case 'done':
      return { ...none, activity: { type: 'done', at, failed: Boolean(m.errorCode) }, settle: true };
    case 'error':
      // A transient error is a recoverable diagnostic; the turn goes on.
      if (m.errorDisposition === 'transient') return null;
      return { ...none, activity: { type: 'error', at }, settle: true };
    default:
      return null;
  }
}
