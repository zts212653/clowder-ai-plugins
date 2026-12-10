import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { diaryProjectionSchema } from '@clowder-ai/plugin-memory-contract/library';
import Database from 'better-sqlite3';

import type { MemoryHostPorts } from '../host-port.js';
import { memorySqliteBinding, type openMemoryStorage } from '../open-memory-storage.js';

export function createDiaryProjection(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'runWrite'>,
  source: MemoryHostPorts['memorySource'],
  dataDir: string,
  ownerUserId: string,
) {
  let connection: Database.Database | undefined;
  function open() {
    const root = realpathSync(dataDir);
    const library = join(root, 'library');
    const directory = join(library, 'world-diary');
    for (const folder of [library, directory]) {
      const entry = lstatSync(folder, { throwIfNoEntry: false });
      if (entry === undefined) mkdirSync(folder);
      else if (!entry.isDirectory() || entry.isSymbolicLink()) throw new TypeError('Invalid diary collection path');
    }
    const target = join(directory, 'evidence.sqlite');
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new TypeError('Invalid diary collection database');
    const db = new Database(target, { nativeBinding: memorySqliteBinding() });
    try {
      if (entry === undefined) initializeDiaryIndex(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS diary_projection_revision (
          doc_anchor TEXT PRIMARY KEY,
          revision INTEGER NOT NULL
        );
      `);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return {
    close() {
      connection?.close();
    },
    async dispatch(value: unknown) {
      const { input: { diary } } = diaryProjectionSchema.parse(value);
      const caller = await source.caller();
      if (caller.userId !== ownerUserId || caller.viewer.type !== 'user') throw new Error('diary_owner_scope_required');
      return storage.runWrite(async () => {
        await source.assertCurrent();
        const db = connection ??= open();
        const anchor = `diary:${diary.diaryId}`;
        db.transaction(() => {
          const revision = db.prepare<[string], { revision: number }>(
            'SELECT revision FROM diary_projection_revision WHERE doc_anchor = ?',
          ).get(anchor);
          if (revision && revision.revision >= diary.revision) return;
          if (diary.status === 'archived' || diary.sealedAt !== undefined) {
            db.prepare('DELETE FROM evidence_passages WHERE doc_anchor = ?').run(anchor);
            db.prepare("DELETE FROM evidence_docs WHERE anchor = ? AND kind = 'diary'").run(anchor);
          } else {
            db.prepare(`
              INSERT INTO evidence_docs (anchor, kind, status, title, summary, keywords, source_path,
                updated_at, drill_down_json, provenance_tier, provenance_source, authority, activation, generalizable)
              VALUES (?, 'diary', 'historical', ?, ?, ?, ?, ?, ?, 'authoritative', ?, 'observed', 'query', 0)
              ON CONFLICT(anchor) DO UPDATE SET
                status = excluded.status, title = excluded.title, summary = excluded.summary,
                keywords = excluded.keywords, source_path = excluded.source_path, updated_at = excluded.updated_at,
                drill_down_json = excluded.drill_down_json, provenance_tier = excluded.provenance_tier,
                provenance_source = excluded.provenance_source, authority = excluded.authority,
                activation = excluded.activation, generalizable = excluded.generalizable
              WHERE evidence_docs.kind = 'diary'
            `).run(anchor, diary.headline, `【现场记录未清洗 · ${diary.localDate} · ${diary.catId} · 卷 ${diary.volumeNo}】${diary.summary}`,
              JSON.stringify(['diary', diary.entryKind, diary.traceKind, diary.catId, diary.localDate]),
              `cat-cafe-diary://${diary.diaryId}`, new Date(diary.updatedAt).toISOString(),
              JSON.stringify({ tool: 'cat_cafe_read_diary', params: { diaryId: diary.diaryId }, hint: '读取这篇第一人称日记原文与 provenance' }),
              `auto-dream:${diary.diaryId}`,
            );
            db.prepare(`
              INSERT INTO evidence_passages (doc_anchor, passage_id, content, speaker, position, created_at)
              VALUES (?, 'diary-body-v1', ?, ?, 0, ?)
              ON CONFLICT(doc_anchor, passage_id) DO UPDATE SET content = excluded.content,
                speaker = excluded.speaker, position = excluded.position, created_at = excluded.created_at
            `).run(anchor, `【现场记录未清洗】\n${diary.bodyMarkdown}`, diary.catId, new Date(diary.writtenAt).toISOString());
          }
          db.prepare(`
            INSERT INTO diary_projection_revision (doc_anchor, revision) VALUES (?, ?)
            ON CONFLICT(doc_anchor) DO UPDATE SET revision = excluded.revision
          `).run(anchor, diary.revision);
        })();
        return { outcome: 'applied' as const };
      });
    },
  };
}

function initializeDiaryIndex(db: Database.Database): void {
  db.exec(`
    CREATE TABLE evidence_docs (
      anchor TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
      title TEXT NOT NULL, summary TEXT, keywords TEXT, source_path TEXT, updated_at TEXT NOT NULL,
      drill_down_json TEXT, provenance_tier TEXT, provenance_source TEXT,
      authority TEXT, activation TEXT, generalizable INTEGER
    );
    CREATE TABLE evidence_passages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, doc_anchor TEXT NOT NULL, passage_id TEXT NOT NULL,
      content TEXT NOT NULL, speaker TEXT, position INTEGER, created_at TEXT NOT NULL,
      UNIQUE(doc_anchor, passage_id)
    );
    CREATE VIRTUAL TABLE evidence_fts USING fts5(title, summary, keywords, content=evidence_docs, content_rowid=rowid);
    CREATE VIRTUAL TABLE passage_fts USING fts5(content, content=evidence_passages, content_rowid=rowid);
    CREATE TRIGGER evidence_docs_ai AFTER INSERT ON evidence_docs BEGIN
      INSERT INTO evidence_fts(rowid, title, summary, keywords) VALUES (new.rowid, new.title, new.summary, new.keywords);
    END;
    CREATE TRIGGER evidence_docs_ad AFTER DELETE ON evidence_docs BEGIN
      INSERT INTO evidence_fts(evidence_fts, rowid, title, summary, keywords) VALUES ('delete', old.rowid, old.title, old.summary, old.keywords);
    END;
    CREATE TRIGGER evidence_docs_au AFTER UPDATE ON evidence_docs BEGIN
      INSERT INTO evidence_fts(evidence_fts, rowid, title, summary, keywords) VALUES ('delete', old.rowid, old.title, old.summary, old.keywords);
      INSERT INTO evidence_fts(rowid, title, summary, keywords) VALUES (new.rowid, new.title, new.summary, new.keywords);
    END;
    CREATE TRIGGER evidence_passages_ai AFTER INSERT ON evidence_passages BEGIN
      INSERT INTO passage_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    CREATE TRIGGER evidence_passages_ad AFTER DELETE ON evidence_passages BEGIN
      INSERT INTO passage_fts(passage_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    END;
    CREATE TRIGGER evidence_passages_au AFTER UPDATE ON evidence_passages BEGIN
      INSERT INTO passage_fts(passage_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      INSERT INTO passage_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
  `);
}
