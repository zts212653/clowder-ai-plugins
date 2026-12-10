import { link, lstat, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { memoryDirectory } from '../legacy-markdown-import.js';
import { provisionEvidence } from '../provision-evidence.js';
import { memorySqliteBinding } from '../sqlite-binding-path.js';

const registrationKey = 'library_registration_root';

/** The private index is published before its catalog row. The recorded root permits a safe retry of that publication. */
export async function provisionRegisteredLibrary(
  dataPath: string,
  collectionId: string,
  sourceRoot: string,
): Promise<boolean> {
  const directory = await memoryDirectory(dataPath, 'library/' + collectionId.replace(':', '-'), true);
  const index = join(directory, 'evidence.sqlite');
  const existing = await lstat(index).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    if (!existing.isFile()) return false;
    const db = new Database(index, { readonly: true, fileMustExist: true, nativeBinding: memorySqliteBinding() });
    try {
      const meta = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='embedding_meta'").get();
      return Boolean(
        meta && db.prepare('SELECT value FROM embedding_meta WHERE key=?').pluck().get(registrationKey) === sourceRoot,
      );
    } finally {
      db.close();
    }
  }

  const staging = await mkdtemp(join(directory, '.library-register-'));
  try {
    const candidate = join(staging, 'evidence.sqlite');
    const db = new Database(candidate, { nativeBinding: memorySqliteBinding() });
    try {
      provisionEvidence(db);
      db.prepare('INSERT INTO embedding_meta(key,value) VALUES (?,?)').run(registrationKey, sourceRoot);
      db.pragma('journal_mode = DELETE');
    } finally {
      db.close();
    }
    await link(candidate, index);
    return true;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
