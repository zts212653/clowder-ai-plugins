import { createHash } from 'node:crypto';
import {
  writeEvidenceItems,
  writeThreadPassages,
  writeThreadSummaryDelta,
} from '@clowder-ai/plugin-memory-contract/index-writes';
import {
  type MemoryIndexThreadRecall,
  type MemoryThreadIndexWrite,
  memoryIndexThreadRecall,
  memoryThreadIndexWrite,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import { writeThreadRecallSuppression } from '@clowder-ai/plugin-memory-contract/thread-recall-writes';
import type Database from 'better-sqlite3';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { mirrorDocAliases } from './doc-alias-mirror.js';
import { indexVectorRetirement } from './index-vector-retirement.js';

export async function dispatchThreadIndexWrite(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
): Promise<number> {
  const { input } = memoryThreadIndexWrite.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner) throw new Error('thread_index_owner_required');
  const { db } = storage;
  return storage.runWrite(async () => {
    await source.assertCurrent();
    return db.transaction(() => {
      return applyThreadIndexWrite(db, input);
    })();
  });
}

export function retireThreadIndexPassages(db: Database.Database, anchor: string) {
  const retirePassage = indexVectorRetirement(db, 'passage');
  const passages = db
    .prepare<[string], string>('SELECT passage_id FROM evidence_passages WHERE doc_anchor=?')
    .pluck()
    .all(anchor);
  for (const id of passages) retirePassage(JSON.stringify([anchor, id]));
  db.prepare('DELETE FROM evidence_passages WHERE doc_anchor=?').run(anchor);
}
export function applyThreadIndexWrite(db: Database.Database, input: MemoryThreadIndexWrite['input']): number {
  if (input.kind === 'aliases') {
    mirrorDocAliases(db);
    return 0;
  }
  const anchor = 'thread-' + input.threadId;
  switch (input.kind) {
    case 'document': {
      if (
        input.item.anchor !== anchor ||
        input.item.kind !== 'thread' ||
        input.item.sourcePath !== 'threads/' + input.threadId
      ) {
        throw new Error('thread_index_document_mismatch');
      }
      const current = db
        .prepare<[string], { source_hash: string | null }>('SELECT source_hash FROM evidence_docs WHERE anchor=?')
        .get(anchor);
      const suppressed = db
        .prepare<[string], { passage_id: string }>(
          'SELECT DISTINCT passage_id FROM message_recall_index_suppressions WHERE doc_anchor=?',
        )
        .all(anchor)
        .map(({ passage_id }) => passage_id.slice('msg-'.length))
        .sort();
      if (
        (current?.source_hash ?? null) !== input.expectedSourceHash ||
        suppressed.length !== input.suppressed.length ||
        suppressed.some((id, i) => id !== input.suppressed[i])
      )
        return 0;
      writeEvidenceItems(db, [input.item]);
      indexVectorRetirement(db, 'document')(anchor);
      if (db.prepare('SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=?').get(anchor)) {
        new EntityRegistryStore(db).refreshMentions([anchor]);
      }
      return 1;
    }
    case 'messages':
    case 'transcript':
      return writeThreadPassages(db, input, indexVectorRetirement(db, 'passage'));
    case 'mentions':
      new EntityRegistryStore(db).refreshMentions([anchor]);
      return 0;
    case 'checkpoint': {
      const put = db.prepare('INSERT OR REPLACE INTO transcript_backfill_files(file_path,fingerprint) VALUES(?,?)');
      for (const [path, fingerprint] of input.files) put.run(path, fingerprint);
      return input.files.length;
    }
    case 'remove': {
      const removed = db.prepare("DELETE FROM evidence_docs WHERE kind='thread' AND anchor=?").run(anchor).changes;
      if (removed) {
        indexVectorRetirement(db, 'document')(anchor);
        retireThreadIndexPassages(db, anchor);
        db.prepare('DELETE FROM entity_mention_pending_docs WHERE doc_anchor=?').run(anchor);
      }
      return removed;
    }
    case 'delta':
      writeThreadSummaryDelta(db, input.threadId, input.tokens, input.signals);
      return 1;
  }
}

export function createThreadRecallIndexWriter(db: Database.Database, compactSourceRevisions = false) {
  // Historical imports can replay thousands of appended fences for one source.
  const longRevision = compactSourceRevisions
    ? db.prepare<[string], string>('SELECT source_hash FROM evidence_docs WHERE anchor=? AND length(source_hash)>128').pluck()
    : undefined;
  const setRevision = longRevision && db.prepare('UPDATE evidence_docs SET source_hash=? WHERE anchor=?');
  const retirePassage = indexVectorRetirement(db, 'passage');
  const retireDocument = indexVectorRetirement(db, 'document');
  const changedAnchors = new Set<string>();
  let aliasesChanged = false;
  return {
    apply(input: MemoryIndexThreadRecall['input']): boolean {
      return writeThreadRecallSuppression(
        db,
        input,
        (anchor, passageId) => {
          retirePassage(JSON.stringify([anchor, passageId]));
          changedAnchors.add(anchor);
          if (input.kind !== 'release') {
            const revision = longRevision?.get(anchor);
            if (revision) setRevision?.run(createHash('sha256').update(revision).digest('hex'), anchor);
          }
        },
        () => { aliasesChanged = true; },
      );
    },
    refreshDerived(): void {
      if (aliasesChanged) {
        mirrorDocAliases(db, [...changedAnchors]);
        const removeMaskedTitle = db.prepare<[string, string]>(`
          DELETE FROM doc_aliases AS alias
          WHERE doc_anchor=? AND source='doc-title' AND alias=?
            AND EXISTS (SELECT 1 FROM message_recall_index_suppressions WHERE doc_anchor=alias.doc_anchor)
        `);
        for (const anchor of changedAnchors) {
          removeMaskedTitle.run(anchor, 'Thread ' + anchor.slice('thread-'.length, 'thread-'.length + 12));
        }
      }
      for (const anchor of changedAnchors) retireDocument(anchor);
      if (changedAnchors.size) new EntityRegistryStore(db).refreshMentions([...changedAnchors]);
    },
  };
}

export function applyThreadRecallIndexWrite(db: Database.Database, input: MemoryIndexThreadRecall['input']): boolean {
  const writer = createThreadRecallIndexWriter(db);
  const changed = writer.apply(input);
  writer.refreshDerived();
  return changed;
}

export async function dispatchThreadRecall(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
) {
  const { input } = memoryIndexThreadRecall.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner) throw new Error('thread_recall_owner_required');
  const { db } = storage;
  return storage.runWrite(async () => {
    await source.assertCurrent();
    return db.transaction(() => applyThreadRecallIndexWrite(db, input)).immediate();
  });
}
