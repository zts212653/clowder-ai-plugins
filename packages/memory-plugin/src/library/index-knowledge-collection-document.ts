import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { writeEvidenceItems } from '@clowder-ai/plugin-memory-contract/index-writes';
import type { LibraryCollectionReadMount } from '@clowder-ai/plugin-memory-contract/library';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import { extractFrontmatter, extractSupersedes } from '../indexer/CatCafeScannerParsing.js';
import { resolveCollectionScanner } from '../indexer/collection-scanner.js';
import { SecretScanner } from '../indexer/SecretScanner.js';
import { memorySqliteBinding } from '../open-memory-storage.js';
import { indexVectorRetirement } from '../operations/index-vector-retirement.js';

const mutableManifest = z.object({
  id: z.string(),
  root: z.string(),
  sensitivity: z.enum(['private', 'restricted', 'internal', 'public']),
  scannerLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal('auto')]).optional(),
  exclude: z.array(z.string()).optional(),
  reviewPolicy: z.object({ authorityCeiling: z.string().min(1) }),
});

export async function indexKnowledgeCollectionDocument(
  mount: LibraryCollectionReadMount,
  root: string,
  path: string,
  expected: { anchor: string; markerId: string },
  assertCurrent: () => Promise<void>,
) {
  if (!mount.sqlitePath) return false;
  const manifest = mutableManifest.parse({ ...mount.manifest, root });
  const { anchor, markerId } = expected;
  const rel = relative(root, path);
  const stem = basename(path, '.md');
  if (
    !path.endsWith('.md') ||
    !rel ||
    isAbsolute(rel) ||
    rel.startsWith('..' + sep) ||
    relative(path, realpathSync(path)) !== '' ||
    !lstatSync(path, { throwIfNoEntry: false })?.isFile()
  )
    return false;
  if (
    stem !== anchor &&
    (!stem.startsWith(anchor + '-') || !/^(?:[2-9]|[1-9]\d+)$/u.test(stem.slice(anchor.length + 1)))
  )
    return false;
  const scanned = resolveCollectionScanner(manifest).parseSingle(path, root);
  // A scanner decline can retire an obsolete index for this exact file, but only a matching
  // immutable materialization header can be submitted by this action.
  const content = scanned?.rawContent ?? (await readFile(path, 'utf8'));
  const frontmatter = extractFrontmatter(content);
  if (
    frontmatter?.anchor !== anchor ||
    frontmatter.materialized_from !== markerId ||
    frontmatter.target_collection !== manifest.id ||
    typeof frontmatter.doc_kind !== 'string' ||
    anchor !== frontmatter.doc_kind + '-' + markerId
  )
    return false;
  const db = new Database(mount.sqlitePath, { fileMustExist: true, nativeBinding: memorySqliteBinding() });
  try {
    const posix = rel.replaceAll('\\', '/');
    const previous = db
      .prepare<[string, string, string], { anchor: string }>(
        'SELECT anchor FROM evidence_docs WHERE anchor LIKE ? AND source_path IN (?,?)',
      )
      .all(manifest.id + ':%', posix, posix.replaceAll('/', '\\'));
    const current = db.prepare<[string], { sourcePath: string | null; sourceHash: string | null }>(
      'SELECT source_path AS sourcePath,source_hash AS sourceHash FROM evidence_docs WHERE anchor=?',
    );
    const retireDocument = indexVectorRetirement(db, 'document');
    const retirePassage = indexVectorRetirement(db, 'passage');
    const retire = (anchor: string) => {
      const rows = db
        .prepare<[string], { id: string }>('SELECT passage_id AS id FROM evidence_passages WHERE doc_anchor=?')
        .all(anchor);
      for (const { id } of rows) retirePassage(JSON.stringify([anchor, id]));
      db.prepare('DELETE FROM evidence_passages WHERE doc_anchor=?').run(anchor);
      retireDocument(anchor);
    };
    const clearEdges = db.prepare(
      "DELETE FROM edges WHERE relation='supersedes' AND provenance='frontmatter' AND from_anchor=?",
    );
    const purge = (anchor: string) => {
      retire(anchor);
      db.prepare('DELETE FROM evidence_docs WHERE anchor=?').run(anchor);
      clearEdges.run(anchor);
    };
    const findings = scanned ? SecretScanner.scan(scanned.rawContent, posix) : [];
    const now = new Date().toISOString();
    await assertCurrent();
    db.transaction(() => {
      const item = scanned?.item;
      const prior = item && current.get(item.anchor);
      const samePath = prior?.sourcePath?.replaceAll('\\', '/') === posix;
      for (const old of previous) {
        if (!item || findings.length || old.anchor !== item.anchor) purge(old.anchor);
      }
      if (!item) return;
      if (findings.length) {
        if (!prior?.sourcePath || samePath) purge(item.anchor);
        return;
      }
      const sourceHash = createHash('sha256').update(content).digest('hex');
      if (prior && !samePath) purge(item.anchor);
      else if (prior && prior.sourceHash !== sourceHash) retire(item.anchor);
      writeEvidenceItems(db, [
        { ...item, sourceHash, updatedAt: now, authority: manifest.reviewPolicy.authorityCeiling },
      ]);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='entity_registry'").get())
        new EntityRegistryStore(db).refreshMentions([item.anchor]);
      clearEdges.run(item.anchor);
      const add = db.prepare(
        "INSERT OR IGNORE INTO edges(from_anchor,to_anchor,relation,from_collection_id,to_collection_id,edge_sensitivity,provenance,created_at) VALUES (?,?,'supersedes',?,?,?,'frontmatter',?)",
      );
      for (const reference of extractSupersedes(frontmatter)) {
        const to = reference.startsWith(manifest.id + ':') ? reference : manifest.id + ':' + reference;
        if (to !== item.anchor) add.run(item.anchor, to, manifest.id, manifest.id, manifest.sensitivity, now);
      }
    }).immediate();
    if (findings.length) {
      throw new Error(
        'Collection ' +
          manifest.id +
          ' incremental update rejected 1 document(s) by SecretScanner (' +
          findings.length +
          ' finding(s))',
      );
    }
    if (!scanned) return false;
    await assertCurrent();
    return true;
  } finally {
    db.close();
  }
}
