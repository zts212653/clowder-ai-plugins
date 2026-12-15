import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { unassignedLabel, type Language } from './language.js';
import type { indexStorage } from './pages.js';
import type { StorageFile } from './scan.js';

type Index = ReturnType<typeof indexStorage>;
type FileDetail = [
  logicalBytes: number, allocatedBytes: number | null, modifiedAt: number,
  duplicateOf: string | null,
];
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
  const directory = dataPath;
  const prefix = 'inventory-' + scopeKey + '-';
  const basename = (generation: string) => prefix + generation.replace(/[^0-9]/g, '') + '.sqlite';
  const filename = (generation: string) => join(directory, basename(generation));
  const { DatabaseSync } = sqlite;
  const open = (generation: string, readOnly = false) => new DatabaseSync(filename(generation), { readOnly });

  async function writeGeneration(index: Index, signal: AbortSignal) {
    const generation = index.summary.scannedAt;
    await mkdir(directory, { recursive: true });
    const db = open(generation);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS generations (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS rows (
          kind TEXT, parent TEXT, ordinal INTEGER, path TEXT, folded TEXT, category TEXT, volume TEXT,
          source INTEGER, worktree INTEGER, owners INTEGER, session INTEGER, item TEXT,
          PRIMARY KEY (kind, parent, ordinal)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS strings (id INTEGER PRIMARY KEY, value TEXT NOT NULL, path_key TEXT);
        BEGIN IMMEDIATE;
      `);
      const insert = db.prepare('INSERT INTO rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const addString = db.prepare('INSERT INTO strings VALUES (?, ?, ?)');
      const strings = new Map<string, number>();
      const intern = (value: string | undefined, path = false) => {
        if (value === undefined) return null;
        const key = path ? 'p:' + value : value;
        const existing = strings.get(key);
        if (existing !== undefined) return existing;
        const id = strings.size + 1;
        strings.set(key, id);
        addString.run(id, value, path ? pathKey(value) : null);
        return id;
      };
      for (const [ordinal, file] of index.files.entries()) {
        const detail: FileDetail = [file.logicalBytes, file.allocatedBytes, file.modifiedAt, file.duplicateOf ?? null];
        insert.run('files', '', ordinal, file.path, unicodeFold(file.path), file.category, file.volume,
          intern(file.sourcePath, true), intern(file.worktreePath, true),
          intern(file.threadIds.length ? JSON.stringify(file.threadIds) : undefined),
          intern(file.session ? JSON.stringify(file.session) : undefined), JSON.stringify(detail));
        if (ordinal % 1024 === 1023) {
          await yieldToRequests();
          signal.throwIfAborted();
        }
      }
      for (const [ordinal, row] of index.worktrees.entries()) {
        insert.run('worktrees', '', ordinal, row.path, unicodeFold(row.path), 'worktree', row.volume, null,
          intern(row.path, true), intern(row.threadIds.length ? JSON.stringify(row.threadIds) : undefined), null, JSON.stringify(row));
      }
      const queue: [string[], Index['conversations']][] = [[[], index.conversations]];
      for (const [path, rows] of queue) {
        let ordinal = 0;
        for (const { children, ...row } of rows.values()) {
          insert.run('conversations', JSON.stringify(path), ordinal++, row.label, unicodeFold(row.label), null, null,
            null, null, null, null, JSON.stringify({ ...row, hasChildren: children.size > 0 }));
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
      const file = filename(index.summary.scannedAt);
      await rename(file, file + '.damaged-' + randomUUID());
      await writeGeneration(index, signal);
    }
  }

  // An empty directory records the exact staged generation across worker restarts.
  const pendingPrefix = prefix + 'pending-';

  async function settle(committed: string | null) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const current = committed === null ? null : basename(committed);
    await Promise.all(entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(pendingPrefix)
      && /^\d{17}$/.test(entry.name.slice(pendingPrefix.length))).map(async ({ name }) => {
      const candidate = prefix + name.slice(pendingPrefix.length) + '.sqlite';
      if (candidate !== current) await rm(join(directory, candidate), { force: true });
      await rmdir(join(directory, name));
    }));
  }

  async function stage(index: Index, signal: AbortSignal) {
    const generation = index.summary.scannedAt;
    await mkdir(directory, { recursive: true });
    // A candidate must never overwrite a committed or otherwise existing index.
    const file = filename(generation);
    await writeFile(file, '', { flag: 'wx' });
    const marker = join(directory, pendingPrefix + generation.replace(/[^0-9]/g, ''));
    await mkdir(marker).catch(async (error) => {
      await rm(file, { force: true });
      throw error;
    });
    await save(index, signal).catch(async (error) => {
      await rm(file, { force: true });
      await rmdir(marker);
      throw error;
    });
  }

  function has(generation: string) {
    let db: Database | undefined;
    try {
      db = open(generation, true);
      return Boolean(db.prepare('SELECT 1 FROM generations WHERE id = ?').get(generation));
    } catch {
      return false;
    } finally {
      db?.close();
    }
  }

  function page(generation: string, raw: Record<string, unknown>, language: Language = 'zh') {
    const str = (key: string) => typeof raw[key] === 'string' ? raw[key].trim() : '';
    const offset = Number(typeof raw.offset === 'number' ? raw.offset : str('offset') || '0');
    const limit = Number(typeof raw.limit === 'number' ? raw.limit : str('limit') || '50');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) return null;
    const view = str('view') === 'worktrees' || str('view') === 'conversations' ? str('view') : 'files';
    const [project, thread, member] = ['projectId', 'threadId', 'catId'].map(str);
    if (view === 'conversations' && ((thread && !project) || (member && !thread))) return null;
    const ancestry = [project, thread, member].filter(Boolean);
    const parent = view === 'conversations' ? JSON.stringify(ancestry) : '';
    const where = ['kind = ?', 'parent = ?'];
    const values: Value[] = [view, parent];
    const term = str('query').toLowerCase();
    // A conversation row with an unknown owner is saved with its Chinese label and shown in the request language.
    const unknownLabel = view === 'conversations' ? unassignedLabel(language, ancestry.length) : undefined;
    if (term && unknownLabel !== undefined) {
      where.push("CASE WHEN json_extract(item, '$.id') = '__unknown__' THEN ? ELSE instr(coalesce(folded, lower(path)), ?) > 0 END");
      values.push(unknownLabel.toLowerCase().includes(term) ? 1 : 0, term);
    } else if (term) {
      where.push('instr(coalesce(folded, lower(path)), ?) > 0');
      values.push(term);
    }
    if (view !== 'conversations') {
      const filters = [
        ['volume', str('volume').toUpperCase()],
        ['category', view === 'files' && (!str('worktreePath') || str('category') !== 'worktree') ? str('category') : ''],
      ];
      for (const [field, value] of filters) {
        if (!value) continue;
        where.push(field + ' = ?');
        values.push(value);
      }
      for (const [column, path] of view === 'files' ? [['source', str('sourcePath')], ['worktree', str('worktreePath')]] : []) {
        if (!path) continue;
        where.push(column + ' IN (SELECT id FROM strings WHERE path_key = ?)');
        values.push(pathKey(path));
      }
      if (thread === '__unknown__') where.push('owners IS NULL');
      else if (thread) {
        where.push('owners IN (SELECT id FROM strings WHERE json_valid(value) AND EXISTS (SELECT 1 FROM json_each(value) WHERE json_each.value = ?))');
        values.push(thread);
      }
    }
    const db = open(generation, true);
    try {
      const match = ' FROM rows WHERE ' + where.join(' AND ');
      const count = view !== 'files' || raw.count !== false;
      const rows = db.prepare('SELECT path, volume, category, source, worktree, owners, session, item' + match + ' ORDER BY ordinal LIMIT ? OFFSET ?')
        .all(...values, count ? limit : limit + 1, offset);
      const lookup = db.prepare('SELECT value FROM strings WHERE id = ?');
      const string = (id: Value | undefined) => id == null ? undefined : lookup.get(id)?.value as string | undefined;
      const items = rows.slice(0, limit).map((row) => {
        if (view !== 'files') {
          const item = JSON.parse(String(row.item));
          return unknownLabel !== undefined && item.id === '__unknown__' ? { ...item, label: unknownLabel } : item;
        }
        const [logicalBytes, allocatedBytes, modifiedAt, duplicateOf] = JSON.parse(String(row.item)) as FileDetail;
        const sourcePath = string(row.source);
        const worktreePath = string(row.worktree);
        const owners = string(row.owners);
        const session = string(row.session);
        return {
          path: row.path, volume: row.volume, category: row.category, logicalBytes, allocatedBytes, modifiedAt,
          threadIds: owners ? JSON.parse(owners) : [],
          ...(sourcePath === undefined ? {} : { sourcePath }),
          ...(worktreePath === undefined ? {} : { worktreePath }),
          ...(session === undefined ? {} : { session: JSON.parse(session) as StorageFile['session'] }),
          ...(duplicateOf === null ? {} : { duplicateOf }),
        };
      });
      if (!count && rows.length > limit) {
        return { state: 'ready', view, scannedAt: generation,
          files: items, nextOffset: offset + limit };
      }
      let total = offset + rows.length;
      if (count) {
        // A committed unfiltered group has dense ordinals. Its last indexed row gives the total.
        total = where.length === 2
          ? Number(db.prepare('SELECT ordinal' + match + ' ORDER BY ordinal DESC LIMIT 1').get(...values)?.ordinal ?? -1) + 1
          : Number(db.prepare('SELECT count(*) AS n' + match).get(...values)?.n);
      }
      return {
        state: 'ready', view, scannedAt: generation, [view]: items, total,
        ...(offset + limit < total ? { nextOffset: offset + limit } : {}),
      };
    } finally {
      db.close();
    }
  }

  async function retain(generation: string) {
    const current = basename(generation);
    const names = new Set(await readdir(directory));
    await Promise.all([...names].filter((name) => {
      const token = name.slice(prefix.length, -'.sqlite'.length);
      return name.startsWith(prefix) && /^\d{17}\.sqlite$/.test(name.slice(prefix.length))
        && name < current && !names.has(pendingPrefix + token);
    }).map((name) => rm(join(directory, name), { force: true })));
  }

  return { save, stage, settle, has, page, retain };
}

const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const unicodeFold = (text: string) =>
  /[^\x00-\x7f]/.test(text) && text.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) !== text.toLowerCase()
    ? text.toLowerCase() : null;
