import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeEvidenceItems } from '@clowder-ai/plugin-memory-contract/index-writes';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../evidence-schema-v84.js';
import { ProfileCollectionScanner } from '../indexer/ProfileCollectionScanner.js';
import { SecretScanner } from '../indexer/SecretScanner.js';
import { memoryDirectory } from '../legacy-markdown-import.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { indexVectorRetirement } from '../operations/index-vector-retirement.js';
import { memorySqliteBinding } from '../sqlite-binding-path.js';
import {
  LEGACY_PROFILE_CAPSULE_RELATIVE_PATH,
  PROFILE_CAPSULE_RELATIVE_PATH,
  PROFILE_CORPUS_RELATIVE_PATH,
  profileUserRelativePath,
} from './profile-contract.js';
import { profileRevisionOf } from './profile-revision.js';

const collection = 'domain:user-profile';
const profiles = /^(?:capsule|operator-capsule|corpus\/shared-facts|relationship\/[A-Za-z0-9._-]+-primer|provenance\/[A-Za-z0-9._-]+)\.md$/;

export function createOwnedProfileIndexRefresh(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'data' | 'runWrite'>,
  owner: string,
) {
  const scanner = new ProfileCollectionScanner(collection);
  return async (userId: string, assertCurrent: () => Promise<void>) => {
    if (userId !== owner) return 'skipped' as const;
    const { dataDir } = storage.data;
    return storage.runWrite(async () => {
      const root = await memoryDirectory(dataDir, profileUserRelativePath(userId), false);
      if (!root) return 'skipped' as const;

      const paths: string[] = [PROFILE_CAPSULE_RELATIVE_PATH, LEGACY_PROFILE_CAPSULE_RELATIVE_PATH, PROFILE_CORPUS_RELATIVE_PATH];
      for (const folder of ['relationship', 'provenance']) {
        const dir = await memoryDirectory(root, folder, false);
        if (!dir) continue;
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const path = folder + '/' + entry.name;
          if (entry.isFile() && profiles.test(path)) paths.push(path);
        }
      }
      const documents = paths.flatMap((path) => {
        const scanned = scanner.parseSingle(join(root, path), root);
        if (!scanned || SecretScanner.scan(scanned.rawContent, path).length) return [];
        return [{
          ...scanned.item,
          sourcePath: path,
          sourceHash: profileRevisionOf(scanned.rawContent).slice(7),
          provenance: scanned.provenance,
          authority: 'validated',
        }];
      });
      await assertCurrent();
      const directory = await memoryDirectory(dataDir, 'library/domain-user-profile', true);
      const dbPath = join(directory, 'evidence.sqlite');
      const stat = await lstat(dbPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (stat && !stat.isFile()) throw new Error('Invalid private Profile index');
      await assertCurrent();
      const db = new Database(dbPath, { nativeBinding: memorySqliteBinding() });
      try {
        db.transaction(() => {
          if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_docs'").get()) db.exec(EVIDENCE_SCHEMA_V84);
          const old = db.prepare<[string], { anchor: string; sourcePath: string | null; sourceHash: string | null }>(
            'SELECT anchor, source_path AS sourcePath, source_hash AS sourceHash FROM evidence_docs WHERE anchor LIKE ?',
          ).all(collection + ':doc/%').filter(({ sourcePath }) => sourcePath && profiles.test(sourcePath.replaceAll('\\', '/')));
          const byAnchor = new Map(documents.map((document) => [document.anchor, document]));
          const retireDocument = indexVectorRetirement(db, 'document');
          const retirePassage = indexVectorRetirement(db, 'passage');
          const passages = db.prepare<[string], { id: string }>('SELECT passage_id AS id FROM evidence_passages WHERE doc_anchor=?');
          const removePassages = db.prepare('DELETE FROM evidence_passages WHERE doc_anchor=?');
          const removeDocument = db.prepare('DELETE FROM evidence_docs WHERE anchor=?');
          for (const row of old) {
            const current = byAnchor.get(row.anchor);
            if (current?.sourceHash === row.sourceHash) continue;
            for (const { id } of passages.all(row.anchor)) retirePassage(JSON.stringify([row.anchor, id]));
            removePassages.run(row.anchor);
            retireDocument(row.anchor);
            if (!current) removeDocument.run(row.anchor);
          }
          const oldHashes = new Map(old.map(({ anchor, sourceHash }) => [anchor, sourceHash]));
          writeEvidenceItems(db, documents.filter(({ anchor, sourceHash }) => oldHashes.get(anchor) !== sourceHash));
        }).immediate();
        return 'refreshed' as const;
      } finally {
        db.close();
      }
    });
  };
}
