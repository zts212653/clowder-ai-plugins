import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import type { indexStorage } from './pages.js';

type Index = ReturnType<typeof indexStorage>;
type Value = string | number | null;
type Row = Record<string, Value>;
type Statement = {
  run(...parameters: Value[]): unknown;
  get(...parameters: Value[]): Row | undefined;
  all(...parameters: Value[]): Row[];
};
type Database = {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
};

// Node exposes this module only on Hosts with the built-in SQLite runtime.
export function localIndex(dataPath: string | undefined, scopeKey: string) {
  const sqlite = process.getBuiltinModule?.('node:sqlite') as {
    DatabaseSync?: new (path: string, options?: { readOnly: boolean }) => Database;
  } | undefined;
  if (!dataPath || !sqlite?.DatabaseSync) return undefined;
  const filename = join(dataPath, 'inventory-' + scopeKey + '.sqlite');
  const { DatabaseSync } = sqlite;
  const open = (readOnly = false) => new DatabaseSync(filename, { readOnly });

  async function writeGeneration(index: Index, signal: AbortSignal) {
    const db = open();
    const generation = index.summary.scannedAt;
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS generations (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS rows (
          generation TEXT, kind TEXT, parent TEXT, ordinal INTEGER, path TEXT, category TEXT, volume TEXT,
          source TEXT, worktree TEXT, owners TEXT, item TEXT,
          PRIMARY KEY (generation, kind, parent, ordinal)
        ) WITHOUT ROWID;
        BEGIN IMMEDIATE;
      `);
      const insert = db.prepare('INSERT INTO rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const [ordinal, file] of index.files.entries()) {
        insert.run(generation, 'files', '', ordinal, file.path.toLowerCase(), file.category, file.volume,
          file.sourcePath ? pathKey(file.sourcePath) : null, file.worktreePath ? pathKey(file.worktreePath) : null,
          JSON.stringify(file.threadIds), JSON.stringify(file));
        if (ordinal % 1024 === 1023) {
          await yieldToRequests();
          signal.throwIfAborted();
        }
      }
      for (const [ordinal, row] of index.worktrees.entries()) {
        insert.run(generation, 'worktrees', '', ordinal, row.path.toLowerCase(), 'worktree', row.volume, null,
          pathKey(row.path), JSON.stringify(row.threadIds), JSON.stringify(row));
      }
      const queue: [string[], Index['conversations']][] = [[[], index.conversations]];
      for (const [path, rows] of queue) {
        let ordinal = 0;
        for (const { children, ...row } of rows.values()) {
          insert.run(generation, 'conversations', JSON.stringify(path), ordinal++, row.label.toLowerCase(), null, null,
            null, null, null, JSON.stringify({ ...row, hasChildren: children.size > 0 }));
          if (children.size) queue.push([[...path, row.id], children]);
        }
      }
      signal.throwIfAborted();
      db.prepare('INSERT INTO generations (id) VALUES (?)').run(generation);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }

  async function save(index: Index, signal: AbortSignal) {
    try {
      await writeGeneration(index, signal);
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof Error && 'errcode' in error && typeof error.errcode === 'number'
        ? error.errcode & 255 : 0;
      if (code !== 11 && code !== 26) throw error; // SQLITE_CORRUPT / SQLITE_NOTADB
      const damaged = filename + '.damaged-' + randomUUID();
      await rename(filename, damaged);
      for (const suffix of ['-wal', '-shm']) {
        await rename(filename + suffix, damaged + suffix).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        });
      }
      await writeGeneration(index, signal);
    }
  }

  function has(generation: string) {
    let db: Database | undefined;
    try {
      db = open(true);
      return Boolean(db.prepare('SELECT 1 FROM generations WHERE id = ?').get(generation));
    } catch {
      return false;
    } finally {
      db?.close();
    }
  }

  function page(generation: string, raw: Record<string, unknown>) {
    const str = (key: string) => typeof raw[key] === 'string' ? raw[key].trim() : '';
    const offset = Number(typeof raw.offset === 'number' ? raw.offset : str('offset') || '0');
    const limit = Number(typeof raw.limit === 'number' ? raw.limit : str('limit') || '50');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) return null;
    const view = str('view') === 'worktrees' || str('view') === 'conversations' ? str('view') : 'files';
    const ancestry = ['projectId', 'threadId', 'catId'].map(str).filter(Boolean);
    const parent = view === 'conversations' ? JSON.stringify(ancestry) : '';
    const where = ['generation = ?', 'kind = ?', 'parent = ?'];
    const values: Value[] = [generation, view, parent];
    const term = str('query').toLowerCase();
    if (term) {
      where.push('instr(path, ?) > 0');
      values.push(term);
    }
    if (view !== 'conversations') {
      const worktree = str('worktreePath');
      const filters = [
        ['volume', str('volume').toUpperCase()],
        ['category', view === 'files' && (!worktree || str('category') !== 'worktree') ? str('category') : ''],
        ['source', str('sourcePath') && pathKey(str('sourcePath'))],
        ['worktree', worktree && pathKey(worktree)],
      ];
      for (const [field, value] of filters) {
        if (!value) continue;
        where.push(field + ' = ?');
        values.push(value);
      }
      const thread = str('threadId');
      if (thread === '__unknown__') where.push('json_array_length(owners) = 0');
      else if (thread) {
        where.push('EXISTS (SELECT 1 FROM json_each(owners) WHERE value = ?)');
        values.push(thread);
      }
    }
    const db = open(true);
    try {
      const match = ' FROM rows WHERE ' + where.join(' AND ');
      const count = view !== 'files' || raw.count !== false;
      const rows = db.prepare('SELECT item' + match + ' ORDER BY ordinal LIMIT ? OFFSET ?')
        .all(...values, count ? limit : limit + 1, offset);
      if (!count && rows.length > limit) {
        return { state: 'ready', view, scannedAt: generation,
          files: rows.slice(0, limit).map(({ item }) => JSON.parse(String(item))), nextOffset: offset + limit };
      }
      const total = count
        ? Number(db.prepare('SELECT count(*) AS n' + match).get(...values)?.n)
        : offset + rows.length;
      return {
        state: 'ready', view, scannedAt: generation, [view]: rows.map(({ item }) => JSON.parse(String(item))), total,
        ...(offset + limit < total ? { nextOffset: offset + limit } : {}),
      };
    } finally {
      db.close();
    }
  }

  async function retain(generation: string, previous: string | undefined) {
    await yieldToRequests();
    const db = open();
    try {
      const old = db.prepare('SELECT id FROM generations WHERE id NOT IN (?, ?)').all(generation, previous ?? generation);
      const nextRows = db.prepare('SELECT kind, parent, ordinal FROM rows WHERE generation = ? LIMIT 1024');
      const drop = db.prepare('DELETE FROM rows WHERE generation = ? AND kind = ? AND parent = ? AND ordinal = ?');
      for (const { id } of old) {
        let rows = nextRows.all(id ?? null);
        while (rows.length) {
          db.exec('BEGIN IMMEDIATE');
          for (const { kind, parent, ordinal } of rows) drop.run(id ?? null, kind ?? null, parent ?? null, ordinal ?? null);
          db.exec('COMMIT');
          await yieldToRequests();
          rows = nextRows.all(id ?? null);
        }
        db.prepare('DELETE FROM generations WHERE id = ?').run(id ?? null);
      }
    } finally {
      db.close();
    }
  }

  return { save, has, page, retain };
}

const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
