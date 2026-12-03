/**
 * The owner's composer draft on the host (cat-cafe `/api/threads/:threadId/composer-draft` at 7b7d2eb5ce),
 * the same draft the desktop composer shows. Every write names the revision it read; the host answers
 * 409 `DRAFT_REVISION_MISMATCH` when the draft changed since. A PUT replaces the whole draft, so a text
 * change writes the draft's attachments (`contentBlocks`) and reply target (`replyTo`) back unchanged.
 * Clearing keeps a record with empty text and the next revision.
 */

import { UpstreamError, type UpstreamClient } from './http.js';

export interface HostDraft {
  readonly text: string;
  readonly revision: number;
  readonly contentBlocks?: readonly unknown[];
  readonly replyTo?: string;
}

export type DraftWrite = { readonly kind: 'saved'; readonly revision: number } | { readonly kind: 'changed' };

const revisionOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const draftPath = (threadId: string) => `/api/threads/${encodeURIComponent(threadId)}/composer-draft`;

/** The current draft; empty text and revision 0 when the owner has none. */
export async function readDraft(upstream: UpstreamClient, threadId: string): Promise<HostDraft> {
  const res = await upstream.json<{ draft?: Record<string, unknown> | null; revision?: unknown } | null>('GET', draftPath(threadId));
  const draft = res?.draft ?? null;
  const blocks = draft?.contentBlocks;
  return {
    text: typeof draft?.text === 'string' ? draft.text : '',
    revision: revisionOf(draft?.revision) ?? revisionOf(res?.revision) ?? 0,
    ...(Array.isArray(blocks) && blocks.length ? { contentBlocks: blocks } : {}),
    ...(typeof draft?.replyTo === 'string' && draft.replyTo ? { replyTo: draft.replyTo } : {}),
  };
}

function failed(method: string, threadId: string, res: { status: number; body: unknown }): UpstreamError {
  return new UpstreamError(res.status, res.body, `${method} composer-draft ${threadId} → ${res.status}`);
}

/**
 * Replace only the text of `current` (as read, at its revision). Empty text on a draft with nothing else
 * in it clears the draft instead. `changed` when the host draft moved on since `current` was read.
 */
export async function writeDraftText(upstream: UpstreamClient, threadId: string, current: HostDraft, text: string): Promise<DraftWrite> {
  const clear = text === '' && !current.contentBlocks?.length && !current.replyTo;
  const method = clear ? 'DELETE' : 'PUT';
  const res = await upstream.send(
    method,
    draftPath(threadId),
    clear
      ? { expectedRevision: current.revision }
      : {
          expectedRevision: current.revision,
          text,
          ...(current.contentBlocks?.length ? { contentBlocks: current.contentBlocks } : {}),
          ...(current.replyTo ? { replyTo: current.replyTo } : {}),
        },
  );
  if (res.status === 409) return { kind: 'changed' };
  if (res.status < 200 || res.status >= 300) throw failed(method, threadId, res);
  const body = res.body as { draft?: { revision?: unknown } | null; revision?: unknown } | null;
  const revision = revisionOf(body?.draft?.revision) ?? revisionOf(body?.revision);
  if (revision === null) throw new UpstreamError(502, body, 'Cat Café saved the draft without a revision');
  return { kind: 'saved', revision };
}

/** Clear the draft if it is still at `expectedRevision`; `changed` when someone typed since. */
export async function clearDraft(upstream: UpstreamClient, threadId: string, expectedRevision: number): Promise<'cleared' | 'changed'> {
  const res = await upstream.send('DELETE', draftPath(threadId), { expectedRevision });
  if (res.status === 409) return 'changed';
  if (res.status < 200 || res.status >= 300) throw failed('DELETE', threadId, res);
  return 'cleared';
}
