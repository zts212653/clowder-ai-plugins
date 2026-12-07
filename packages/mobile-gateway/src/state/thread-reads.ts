import type { UpstreamClient } from '../upstream/http.js';
import { readThread } from '../upstream/reads.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';

/**
 * Thread data from the host (a read, or a write's answer) is as of when the host served it. When a write
 * for that thread landed in the store while it was in flight, it may be older than that write: it is not
 * applied, and the thread is read again. That read starts after the write, so it is newer, and it is taken
 * under the same rule. It repeats only while writes keep landing (bounded by the owner's own), so no cap.
 */

/** Read one thread into the store. Null when the host does not have it (or it is not a listed thread). */
export async function readThreadInto(store: GatewayStore, upstream: UpstreamClient, threadId: string): Promise<UpstreamThread | null> {
  for (;;) {
    const mark = store.threadsMark();
    const thread = await readThread(upstream, threadId);
    const taken = thread ? store.upsertThread(thread, mark) : store.forgetThread(threadId, mark);
    if (taken) return thread && isListedThread(thread) ? thread : null;
  }
}

/** A write's answer, `sentMark` taken when the write was sent: taken in, or the thread is read again. */
export async function takeThreadAnswer(store: GatewayStore, upstream: UpstreamClient, answer: UpstreamThread, sentMark: number): Promise<void> {
  if (!store.upsertThread(answer, sentMark)) await readThreadInto(store, upstream, answer.id);
}
