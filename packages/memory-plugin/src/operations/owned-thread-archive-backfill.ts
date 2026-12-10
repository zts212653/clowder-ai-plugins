import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { applyThreadIndexWrite } from './index-threads.js';

const pageSize = 50;
const eventLimit = 100;

export function createOwnedThreadArchiveBackfill(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  threads: Pick<PluginThreadHost, 'listSessionArchives' | 'readSessionArchive'>,
) {
  const list = threads.listSessionArchives?.bind(threads);
  const read = threads.readSessionArchive?.bind(threads);
  if (!list || !read) return undefined;
  const { db } = storage;
  const checkpoint = db
    .prepare<[string], string>('SELECT fingerprint FROM transcript_backfill_files WHERE file_path=?')
    .pluck();
  const present = db.prepare('SELECT 1 FROM evidence_passages WHERE doc_anchor=? AND passage_id=?');
  const lastPosition = db
    .prepare<[string], number>(
      "SELECT MAX(position) FROM evidence_passages WHERE doc_anchor=? AND passage_id LIKE 'transcript-%'",
    )
    .pluck();

  return async (threadId: string, assertCurrent: () => Promise<void>) => {
    let before: { updatedAt: number; sessionId: string } | undefined;
    for (;;) {
      await assertCurrent();
      const archives = await list({ threadId, limit: pageSize, ...(before ? { before } : {}) });
      for (const { sessionId, catId, revision, status } of archives) {
        if (status !== 'sealed') continue;
        const key = [threadId, catId, sessionId, 'events.jsonl'].join('/');
        if (checkpoint.get(key) === revision) continue;
        const fragments = new Map<string, { blocks: string[]; time: number; catId: string }>();
        let cursor: { eventNo: number } | undefined;
        let complete = false;
        for (;;) {
          await assertCurrent();
          const page = await read({ threadId, sessionId, revision, limit: eventLimit, ...(cursor ? { cursor } : {}) });
          if (page.status !== 'ready') break;
          for (const event of page.events) {
            if (event.kind !== 'text') continue;
            const invocation = event.invocationId ?? sessionId + '-noninv';
            const group = fragments.get(invocation);
            if (group) group.blocks.push(event.content);
            else fragments.set(invocation, { blocks: [event.content], time: event.t, catId });
          }
          if (!page.next) {
            complete = true;
            break;
          }
          cursor = page.next;
        }
        if (!complete) continue;
        await storage.runWrite(async () => {
          await assertCurrent();
          db.transaction(() => {
            if (checkpoint.get(key) === revision) return;
            const anchor = 'thread-' + threadId;
            let position = Math.max(9999, lastPosition.get(anchor) ?? 0) + 1;
            const passages = [...fragments].flatMap(([invocation, fragment]) => {
              const content = fragment.blocks.join('');
              const date = new Date(fragment.time);
              const id = 'transcript-' + invocation;
              if (!content.trim() || Number.isNaN(date.getTime()) || present.get(anchor, id)) return [];
              return [{ id, content, speaker: fragment.catId, position: position++, createdAt: date.toISOString() }];
            });
            for (let offset = 0; offset < passages.length; offset += 16) {
              applyThreadIndexWrite(db, {
                kind: 'transcript',
                threadId,
                passages: passages.slice(offset, offset + 16),
              });
            }
            if (passages.length) applyThreadIndexWrite(db, { kind: 'mentions', threadId });
            applyThreadIndexWrite(db, { kind: 'checkpoint', threadId, files: [[key, revision]] });
          }).immediate();
        });
      }
      const last = archives.at(-1);
      if (!last || archives.length < pageSize) return;
      before = { updatedAt: last.updatedAt, sessionId: last.sessionId };
    }
  };
}
